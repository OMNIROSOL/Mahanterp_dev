import 'dotenv/config';
process.env.TZ = 'Africa/Lusaka';
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import cors from 'cors';
import multer from 'multer';
import nodemailer from 'nodemailer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import procurementRouter from './procurement';
import {
  postSalesInvoice,
  postPurchaseInvoice,
  postReceipt,
  postPayment,
  postTransfer,
  postExpenseClaim,
  postCreditNote,
  refreshSalesInvoiceBalance,
  postDebitNote,
  postInventoryWriteOff,
  postJournalEntryDoc,
  syncSalesInvoiceStock,
  syncPurchaseInvoiceStock,
  reverseJournal,
  reversePaymentAllocations,
  signedBalance,
  backfillUnpostedDocuments,
  listReceiptAllocations,
  listPaymentAllocations,
  purchaseDebitCredits,
  ensureAllocationTables,
  customersMoneyPositions,
  suppliersMoneyPositions,
  unrealizedFxReport,
} from './ledger';
import { currencyCode, ensureMultiCurrencyColumns, resolveRateAtDate } from './currency';
import { employeePayload, ensureHrTables } from './hr';
import { loadQuantityPositions, refreshPurchaseOrderStatus } from './stockQuantities';
import { registerPostingReports } from './postingReports';
import { registerPostingSettings, validateCustomFields } from './postingSettings';
import { generateNextReference as nextDocumentReference } from './documentReferences';
import { ensurePayrollTables, registerPayrollRoutes } from './payroll';
import { registerMilReportRoutes } from './milReports';
import { ensurePhase5Tables, registerPhase5Routes, checkLockDate } from './phase5';

const app = express();
console.log('Connecting to DB:', process.env.DATABASE_URL ? 'URL found' : 'URL MISSING');
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10000, // Increased timeout
  idleTimeoutMillis: 30000,
  max: 20 // Increased pool size
});

pool.on('connect', (client) => {
  // Optional: log which request this client belongs to if possible, 
  // but for now just general log
  console.log('Database pool: New client connected');
});

pool.on('error', (err) => {
  console.error('CRITICAL: Database pool error:', err);
});

const adapter = new PrismaPg(pool);
export const prisma = new PrismaClient({ adapter });
const PORT = process.env.PORT || 3005;

const formatDate = (date: Date | null | undefined) => {
  if (!date) return '';
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}.${month}.${year}`;
};

const formatDateTime = (date: Date | null | undefined) => {
  if (!date) return '';
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();

  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const seconds = String(d.getSeconds()).padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  hours = hours ? hours : 12; // the hour '0' should be '12'
  const strTime = String(hours).padStart(2, '0') + ':' + minutes + ':' + seconds + ' ' + ampm;

  return `${day}.${month}.${year} ${strTime}`;
};

const parseDate = (d: any) => {
  if (!d) return undefined;
  if (typeof d === 'string' && d.includes('.')) {
    const datePart = d.split(' ')[0];
    const [day, month, year] = datePart.split('.').map(Number);
    const date = new Date(year, month - 1, day);
    if (!isNaN(date.getTime())) {
      return date;
    }
  }
  const date = new Date(d);
  return isNaN(date.getTime()) ? undefined : date;
};

const adjustItemInventory = async (
  itemId: string,
  qtyChange: number,
  transactionType: string,
  sourceDocumentId: string | null,
  locationNameOrId?: string | null,
  tx: any = prisma
) => {
  console.log(`[INVENTORY ADJUST] ItemID: ${itemId}, QtyChange: ${qtyChange}, Type: ${transactionType}, SrcDoc: ${sourceDocumentId}, Location: ${locationNameOrId}`);
  
  const affectsOwned = ['Debit Note', 'Credit Note', 'Write-Off'].includes(transactionType);
  // Custody documents change physical stock; returns and write-offs also change ownership.
  const updatedItem = await tx.item.update({
    where: { id: itemId },
    data: {
      qtyOnHand: {
        increment: qtyChange
      },
      ...(affectsOwned ? { qtyOwned: { increment: qtyChange } } : {})
    }
  });
  console.log(`[INVENTORY ADJUST] New qtyOnHand for item ${itemId}: ${updatedItem.qtyOnHand}`);

  // 2. Resolve locationId
  const requestedLocation = locationNameOrId || 'Main Warehouse';
  const isLocationId = /^[0-9a-f-]{36}$/i.test(requestedLocation);
  const loc = await tx.location.findFirst({
    where: isLocationId ? { id: requestedLocation } : { name: requestedLocation }
  });
  if (!loc) throw new Error(`Inventory location not found: ${requestedLocation}`);
  const locationId = loc.id;
  
  // 2.5. Validate negative stock
  if (qtyChange < 0) {
    const locationStock = await tx.stockLedger.aggregate({
      where: { itemId, locationId, dimension: { not: 'owned' } },
      _sum: { qtyChange: true }
    });
    const currentQty = Number(locationStock._sum.qtyChange || 0);
    if (currentQty + qtyChange < 0) {
      const item = await tx.item.findUnique({ where: { id: itemId } });
      const loc = await tx.location.findUnique({ where: { id: locationId } });
      throw new Error(`Insufficient stock for ${item?.itemName || itemId} in ${loc?.name || 'location'}. Available: ${currentQty}, Requested: ${Math.abs(qtyChange)}`);
    }
  }

  // 3. Create the StockLedger entry
  await tx.stockLedger.create({
    data: {
      itemId,
      locationId,
      qtyChange,
      transactionType,
      dimension: affectsOwned ? 'both' : 'physical',
      sourceDocumentId
    }
  });
};

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use('/api/procurement', procurementRouter);

// Add a simple request tracker
let requestId = 0;
app.use((req, res, next) => {
  const id = ++requestId;
  (req as any).requestId = id;
  const start = Date.now();
  console.log(`[REQ ${id}] ${req.method} ${req.url}`);

  res.on('finish', () => {
    const duration = Date.now() - start;
    console.log(`[REQ ${id}] Finished in ${duration}ms with status ${res.statusCode}`);
  });
  next();
});

const JWT_SECRET = process.env.JWT_SECRET || 'supersecretfallbackkey';

// --- AUTHENTICATION ---
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await prisma.profiles.findFirst({
      where: {
        OR: [
          { email: email },
          { username: email }
        ]
      },
      include: { roles: true }
    });
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Special case for unseeded passwords (if user hasn't set one up yet)
    if (!user.password_hash) {
      return res.status(401).json({ error: 'Account not set up. Contact Administrator.' });
    }

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = jwt.sign(
      { userId: user.id, email: user.email, role: user.roles?.name || 'User', roleId: user.role_id },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      token,
      user: {
        id: user.id,
        name: user.full_name,
        email: user.email,
        role: user.roles?.name || 'User',
        roleId: user.role_id,
        avatar: user.full_name ? user.full_name.substring(0, 2).toUpperCase() : 'U'
      }
    });
  } catch (error: any) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Middleware
const authenticateToken = (req: any, res: any, next: any) => {
  // We'll skip token check for some public routes if necessary
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    // For now, if no token, just proceed but don't set req.user to avoid breaking the whole app instantly
    // In a strict environment, return 401.
    return next();
  }

  jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
    if (err) return next();
    req.user = user;
    next();
  });
};

app.use(authenticateToken);

// --- CURRENCIES ---
app.get('/api/currencies', async (req, res) => {
  const fallback = [
    { code: 'ZMW', name: 'Zambian Kwacha', symbol: 'K', decimalPlaces: 2 },
    { code: 'USD', name: 'US Dollar', symbol: '$', decimalPlaces: 2 },
    { code: 'EUR', name: 'Euro', symbol: '€', decimalPlaces: 2 },
    { code: 'GBP', name: 'British Pound', symbol: '£', decimalPlaces: 2 },
    { code: 'ZAR', name: 'South African Rand', symbol: 'R', decimalPlaces: 2 },
  ];
  try {
    const currencies = await prisma.currency.findMany({
      orderBy: { code: 'asc' }
    });
    res.json(currencies.length ? currencies : fallback);
  } catch (err: any) {
    res.json(fallback);
  }
});

app.post('/api/currencies', async (req, res) => {
  const { code, name, symbol, isSystem, decimalPlaces } = req.body;
  try {
    const currency = await prisma.currency.create({
      data: {
        code,
        name,
        symbol,
        isSystem: isSystem || false,
        decimalPlaces: decimalPlaces || 2
      }
    });
    res.json(currency);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/currencies/:code', async (req, res) => {
  const { code: paramCode } = req.params;
  const { name, symbol, isSystem, decimalPlaces } = req.body;
  try {
    const currency = await prisma.currency.update({
      where: { code: paramCode },
      data: {
        name,
        symbol,
        isSystem,
        decimalPlaces
      }
    });
    res.json(currency);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/currencies/:code', async (req, res) => {
  const { code } = req.params;
  try {
    await prisma.currency.delete({
      where: { code }
    });
    res.json({ success: true });
  } catch (err: any) {
    if (err.code === 'P2003') {
      return res.status(400).json({ error: 'Cannot delete currency because it is used in other records.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// --- USERS ---
app.get('/api/exchange-rates', async (req, res) => {
  try {
    const { currency } = req.query;
    const whereClause = currency ? { currencyCode: String(currency) } : {};
    const rates = await prisma.exchangeRate.findMany({
      where: whereClause,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
    });
    res.json(rates);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/exchange-rates/at-date', async (req, res) => {
  try {
    const date = String(req.query.date || '');
    const currency = currencyCode(String(req.query.currency || 'ZMW'));
    const rate = await resolveRateAtDate(prisma, date || new Date(), currency);
    res.json({ currency, date: date || new Date().toISOString().slice(0, 10), rate });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/exchange-rates', async (req, res) => {
  const { date, currencyCode, rate, isCurrent } = req.body;
  try {
    // If setting as current, unset others for this currency
    if (isCurrent) {
      await prisma.exchangeRate.updateMany({
        where: { currencyCode, isCurrent: true },
        data: { isCurrent: false }
      });
    }
    
    const newRate = await prisma.exchangeRate.create({
      data: {
        date: new Date(date),
        currencyCode,
        rate: Number(rate),
        isCurrent: isCurrent || false
      }
    });
    res.json(newRate);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/exchange-rates/:id', async (req, res) => {
  const { id } = req.params;
  const { date, currencyCode, rate, isCurrent } = req.body;
  try {
    if (isCurrent) {
      await prisma.exchangeRate.updateMany({
        where: { currencyCode, isCurrent: true, id: { not: id } },
        data: { isCurrent: false }
      });
    }

    const updated = await prisma.exchangeRate.update({
      where: { id },
      data: {
        date: new Date(date),
        currencyCode,
        rate: Number(rate),
        isCurrent: isCurrent || false
      }
    });
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/exchange-rates/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.exchangeRate.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- USERS ---
app.get('/api/users', async (req, res) => {
  try {
    const users = await prisma.profiles.findMany({ include: { roles: true } });
    res.json(users);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', async (req: any, res: any) => {
  try {
    // Check if admin (if req.user is set)
    if (req.user && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only admins can create users.' });
    }

    const { email, username, full_name, role_id, password } = req.body;
    
    // Check email uniqueness
    const existingEmail = await prisma.profiles.findUnique({ where: { email } });
    if (existingEmail) {
      return res.status(400).json({ error: 'User with this email already exists' });
    }

    // Check username uniqueness if provided
    if (username) {
      const existingUsername = await prisma.profiles.findUnique({ where: { username } });
      if (existingUsername) {
        return res.status(400).json({ error: 'User with this username already exists' });
      }
    }

    const password_hash = await bcrypt.hash(password, 10);

    const newUser = await prisma.profiles.create({
      data: {
        email,
        username: username || null,
        full_name,
        role_id,
        password_hash,
        is_active: true
      }
    });
    res.json(newUser);
  } catch (err: any) {
    console.error('Error creating user:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/users/:id', async (req: any, res: any) => {
  try {
    if (req.user && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only admins can update users.' });
    }
    const { id } = req.params;
    const { email, username, full_name, role_id, password } = req.body;
    
    // Check username uniqueness if changing
    if (username) {
      const existingUsername = await prisma.profiles.findUnique({ where: { username } });
      if (existingUsername && existingUsername.id !== id) {
        return res.status(400).json({ error: 'User with this username already exists' });
      }
    }

    let updateData: any = { email, username: username || null, full_name, role_id };
    if (password) {
      updateData.password_hash = await bcrypt.hash(password, 10);
    }

    const updatedUser = await prisma.profiles.update({
      where: { id },
      data: updateData
    });
    res.json(updatedUser);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req: any, res: any) => {
  try {
    if (req.user && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only admins can delete users.' });
    }
    const { id } = req.params;
    await prisma.profiles.delete({ where: { id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- ROLES ---
app.get('/api/roles', async (req, res) => {
  try {
    const rolesList = await prisma.roles.findMany({ include: { permissions: true } });
    const formattedRoles = rolesList.map((r: any) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      permissions: (r.permissions || []).map((p: any) => ({
        id: p.id,
        screenId: p.screen_id,
        screen_id: p.screen_id,
        view: p.can_view,
        canView: p.can_view,
        can_view: p.can_view,
        add: p.can_add,
        canAdd: p.can_add,
        can_add: p.can_add,
        edit: p.can_edit,
        canEdit: p.can_edit,
        can_edit: p.can_edit,
        delete: p.can_delete,
        canDelete: p.can_delete,
        can_delete: p.can_delete,
        full: p.can_view && p.can_add && p.can_edit && p.can_delete
      }))
    }));
    res.json(formattedRoles);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/roles', async (req: any, res: any) => {
  try {
    if (req.user && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only admins can create roles.' });
    }
    const { name, description, permissions } = req.body;
    const newRole = await prisma.roles.create({
      data: {
        name,
        description,
        permissions: {
          create: permissions?.map((p: any) => ({
            screen_id: p.screenId || p.screen_id,
            can_view: Boolean(p.view ?? p.canView ?? p.can_view),
            can_add: Boolean(p.add ?? p.canAdd ?? p.can_add),
            can_edit: Boolean(p.edit ?? p.canEdit ?? p.can_edit),
            can_delete: Boolean(p.delete ?? p.canDelete ?? p.can_delete)
          })) || []
        }
      },
      include: { permissions: true }
    });
    res.json(newRole);
  } catch (err: any) {
    console.error('Failed to create role:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/roles/:id', async (req: any, res: any) => {
  try {
    if (req.user && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only admins can modify roles.' });
    }
    const { id } = req.params;
    const { name, description, permissions } = req.body;

    // First, delete existing permissions
    await prisma.permissions.deleteMany({ where: { role_id: id } });

    // Then, update role and recreate permissions
    const updatedRole = await prisma.roles.update({
      where: { id },
      data: {
        name,
        description,
        permissions: {
          create: permissions?.map((p: any) => ({
            screen_id: p.screenId || p.screen_id,
            can_view: Boolean(p.view ?? p.canView ?? p.can_view),
            can_add: Boolean(p.add ?? p.canAdd ?? p.can_add),
            can_edit: Boolean(p.edit ?? p.canEdit ?? p.can_edit),
            can_delete: Boolean(p.delete ?? p.canDelete ?? p.can_delete)
          })) || []
        }
      },
      include: { permissions: true }
    });

    res.json(updatedRole);
  } catch (err: any) {
    console.error('Failed to update role:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/test-patch-route', (req, res) => {
  res.json({ message: 'PATCH test route is reachable' });
});

app.get('/api/ping', (req, res) => res.json({ pong: "tax-codes-fixed" }));

// Removed duplicate purchase-invoice routes
app.get('/api/items/:id/locations', async (req, res) => {
  try {
    const { id } = req.params;
    const stockByLocation = await prisma.stockLedger.groupBy({
      by: ['locationId'],
      where: { itemId: id, dimension: { not: 'owned' } },
      _sum: { qtyChange: true },
    });
    
    const locationIds = stockByLocation.map(s => s.locationId);
    const locations = await prisma.location.findMany({
      where: { id: { in: locationIds } }
    });
    
    const locationMap = locations.reduce((acc: any, loc: any) => {
      acc[loc.id] = loc.name;
      return acc;
    }, {});
    
    const result = stockByLocation.map(s => ({
      locationId: s.locationId,
      locationName: locationMap[s.locationId] || 'Unknown Location',
      qty: Number(s._sum.qtyChange) || 0
    }));
    
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching item locations:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/items/:id/allocations', async (req, res) => {
  try {
    const { id } = req.params;
    const quoteItems = await prisma.quoteItem.findMany({
      where: {
        itemId: id,
        order: {
          status: 'Ordered'
        }
      },
      include: {
        order: {
          include: { customer: true }
        }
      }
    });
    
    const result = quoteItems.map((qi: any) => ({
      reference: qi.order.reference,
      customerName: qi.order.customer?.name || 'Unknown',
      date: qi.order.orderDate,
      qty: Number(qi.qty) || 0,
      status: qi.order.status
    }));
    
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});


app.patch('/api/delivery-notes/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  console.log(`PATCH DELIVERY NOTE STATUS HIT: ID=${id}, Status=${status}`);
  try {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const existing = await prisma.deliveryNote.findFirst({
      where: {
        OR: [
          { id: isUuid ? id : undefined },
          { reference: id }
        ]
      },
      include: { items: true }
    });

    if (!existing) {
      console.warn(`Delivery note not found for status update: ${id}`);
      return res.status(404).json({ error: 'Delivery note not found' });
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Revert old stock deduction if status was 'Delivered'
      if (existing.status === 'Delivered' && status !== 'Delivered') {
        for (const item of existing.items) {
          if (item.itemId) {
            await tx.item.update({
              where: { id: item.itemId },
              data: { qtyOnHand: { increment: Number(item.qty) } }
            });
          }
        }
        await tx.stockLedger.deleteMany({ where: { sourceDocumentId: existing.id } });
      }

      // 2. Perform the update
      const updatedDn = await tx.deliveryNote.update({
        where: { id: existing.id },
        data: { status },
        include: { items: true }
      });

      // 3. Apply new stock deduction if status is 'Delivered'
      if (status === 'Delivered' && existing.status !== 'Delivered') {
        for (const item of updatedDn.items) {
          if (item.itemId) {
            await adjustItemInventory(
              item.itemId,
              -Number(item.qty),
              'Delivery Note',
              updatedDn.id,
              updatedDn.inventoryLocation,
              tx
            );
          }
        }
      }

      return updatedDn;
    });

    res.json(result);
  } catch (err: any) {
    console.error('PATCH DELIVERY NOTE STATUS ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

const generateNextReference = (type: string, tx: any = prisma) => nextDocumentReference(type, tx);

// Root endpoint
app.get('/', (req, res) => {
  res.send('🚀 ERP Backend is running');
});

app.get('/api/test-db', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW()');
    res.json({ success: true, now: result.rows[0].now });
  } catch (err: any) {
    console.error('DB Test Failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- MASTER DATA ---
app.get('/api/customers', async (req, res) => {
  try {
    const customers = await prisma.customer.findMany({
      orderBy: { createdAt: 'desc' }
    });
    const positions = await customersMoneyPositions(prisma, customers);
    const quantities = await loadQuantityPositions(prisma);
    const customersWithBalance = customers.map(customer => {
      const pos = positions[customer.id] || { debit: 0, debitBase: 0, advance: 0, advanceBase: 0, balance: 0, balanceBase: 0 };
      return {
        ...customer,
        ...(quantities.customers.get(customer.id) || { qtyToDeliver: 0 }),
        debit: pos.debit,
        debitBase: pos.debitBase,
        advance: pos.advance,
        advanceBase: pos.advanceBase,
        accountsReceivable: pos.debit,
        balance: pos.balance,
        balanceBase: pos.balanceBase,
        status: customer.inactive ? 'Inactive' : (pos.balance <= 0 ? 'Paid' : 'Unpaid')
      };
    });

    res.json(customersWithBalance);
  } catch (err: any) {
    console.error('Error fetching customers:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/customers/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const customer = await prisma.customer.findUnique({
      where: { id }
    });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const pos = await customersMoneyPositions(prisma, [customer]);
    const money = pos[customer.id] || { debit: 0, debitBase: 0, advance: 0, advanceBase: 0, balance: 0, balanceBase: 0 };

    res.json({
      ...customer,
      debit: money.debit,
      debitBase: money.debitBase,
      advance: money.advance,
      advanceBase: money.advanceBase,
      accountsReceivable: money.debit,
      balance: money.balance,
      balanceBase: money.balanceBase,
      status: customer.inactive ? 'Inactive' : (money.balance <= 0 ? 'Paid' : 'Unpaid')
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/customers/:id/invoices', async (req, res) => {
  try {
    const invoices = await prisma.invoice.findMany({
      where: { customerId: req.params.id },
      include: { customer: true },
      orderBy: [{ issueDate: 'asc' }, { createdAt: 'asc' }]
    });
    res.json(invoices.map((inv) => {
      const grand = Number(inv.grandTotal || 0);
      const due = Number(inv.balanceDue ?? grand);
      return {
        id: inv.id,
        reference: inv.reference,
        issueDate: inv.issueDate,
        dueDate: inv.dueDate,
        grandTotal: grand,
        balanceDue: due,
        status: inv.status,
        currency: inv.currency || 'ZMW',
        customerId: inv.customerId,
        customerName: inv.customer?.name || ''
      };
    }));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/customers', async (req, res) => {
  try {
    const data = req.body;
    const customerCode = data.code || await generateNextReference('customer');
    const result = await prisma.customer.create({
      data: {
        code: customerCode,
        name: data.name,
        email: data.email,
        currency: data.currency,
        billingAddress: data.billingAddress,
        deliveryAddress: data.deliveryAddress,
        tpin: data.tpin,
        division: data.division,
        salesPerson: data.salesPerson,
        creditDays: data.creditDays ? parseInt(data.creditDays.toString()) : undefined,
        creditLimit: data.creditLimit ? parseFloat(data.creditLimit.toString()) : undefined,
        documentation: data.documentation,
        inactive: data.inactive || false,
        status: data.status || 'Active',
      }
    });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/customers/:id/transactions', async (req, res) => {
  const { id } = req.params;
  try {
    const customer = await prisma.customer.findUnique({ where: { id } });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const invoices = await prisma.invoice.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } });
    const receipts = await prisma.receipt.findMany({ where: { paidByContact: customer.name }, orderBy: { createdAt: 'asc' } });
    const creditNotes = await prisma.creditNote.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } });

    const transactions: any[] = [];
    for (const inv of invoices) {
      const invDate = inv.issueDate || inv.createdAt || new Date();
      transactions.push({
        id: inv.id,
        date: formatDate(invDate),
        timestamp: new Date(invDate).getTime(),
        transaction: `Invoice - ${inv.reference || ''}`,
        customer: customer.name,
        bankAccount: null,
        description: (inv as any).description || '',
        amount: Number(inv.grandTotal) || 0,
        currency: inv.currency || customer.currency,
      });
    }

    for (const rec of receipts) {
      const recDate = rec.date || rec.createdAt || new Date();
      transactions.push({
        id: rec.id,
        date: formatDate(recDate),
        timestamp: new Date(recDate).getTime(),
        transaction: `Receipt - ${rec.reference || ''}`,
        customer: customer.name,
        bankAccount: rec.receivedInAccount || '',
        description: rec.description || '',
        amount: -(Number(rec.amount) || 0),
        currency: rec.currency || customer.currency,
      });
    }

    for (const cn of creditNotes) {
      const cnDate = cn.issueDate || cn.createdAt || new Date();
      transactions.push({
        id: cn.id,
        date: formatDate(cnDate),
        timestamp: new Date(cnDate).getTime(),
        transaction: `Credit Note - ${cn.reference || ''}`,
        customer: customer.name,
        bankAccount: null,
        description: cn.description || '',
        amount: -(Number(cn.grandTotal) || 0),
        currency: cn.currency || customer.currency,
      });
    }

    transactions.sort((a, b) => a.timestamp - b.timestamp);

    let balance = 0;
    for (const t of transactions) {
      balance += t.amount;
      t.balance = balance;
    }

    transactions.sort((a, b) => b.timestamp - a.timestamp);

    res.json(transactions);
  } catch (err: any) {
    console.error('Customer transactions error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/customers/:id/statement', async (req, res) => {
  const { id } = req.params;
  try {
    const customer = await prisma.customer.findUnique({ where: { id } });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const formatToDMY = (d: Date | string | null | undefined): string => {
      if (!d) return '';
      const dt = new Date(d);
      if (isNaN(dt.getTime())) return '';
      const day = String(dt.getDate()).padStart(2, '0');
      const month = String(dt.getMonth() + 1).padStart(2, '0');
      const year = dt.getFullYear();
      return `${day}.${month}.${year}`;
    };

    const fromQuery = req.query.from ? new Date(String(req.query.from)) : null;
    const toQuery = req.query.to ? new Date(String(req.query.to)) : null;
    if (toQuery) toQuery.setHours(23, 59, 59, 999);

    const [invoices, receipts, creditNotes] = await Promise.all([
      prisma.invoice.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } }),
      prisma.receipt.findMany({ where: { paidByContact: customer.name }, orderBy: { createdAt: 'asc' } }),
      prisma.creditNote.findMany({ where: { customerId: id }, orderBy: { createdAt: 'asc' } })
    ]);

    const allTx: any[] = [];
    for (const inv of invoices) {
      if (inv.status === 'Draft') continue;
      const invDate = inv.issueDate || inv.createdAt || new Date();
      allTx.push({
        id: inv.id,
        dateObj: new Date(invDate),
        date: formatToDMY(invDate),
        transactionType: 'Sales Invoice',
        reference: inv.reference || '',
        description: (inv.docOptions as any)?.description || '',
        debit: Number(inv.grandTotal || 0),
        credit: 0
      });
    }

    for (const rec of receipts) {
      const recDate = rec.date || rec.createdAt || new Date();
      allTx.push({
        id: rec.id,
        dateObj: new Date(recDate),
        date: formatToDMY(recDate),
        transactionType: 'Receipt',
        reference: rec.reference || '',
        description: rec.description || '',
        debit: 0,
        credit: Number(rec.amount || 0)
      });
    }

    for (const cn of creditNotes) {
      if (['Draft', 'Cancelled', 'Void'].includes(cn.status)) continue;
      const cnDate = cn.issueDate || cn.createdAt || new Date();
      allTx.push({
        id: cn.id,
        dateObj: new Date(cnDate),
        date: formatToDMY(cnDate),
        transactionType: 'Credit Note',
        reference: cn.reference || '',
        description: cn.description || '',
        debit: 0,
        credit: Number(cn.grandTotal || 0)
      });
    }

    const journals = await prisma.journalEntryLine.findMany({ where: { customerId: id }, include: { journal: true } });
    for (const line of journals) {
      const date = line.journal.date;
      const foreign = currencyCode(customer.currency) !== 'ZMW';
      allTx.push({ id: line.journalId, dateObj: new Date(date), date: formatToDMY(date),
        transactionType: 'Journal Entry', reference: line.journal.reference,
        description: line.description || line.journal.description || '',
        debit: Number(foreign ? line.foreignDebit : line.debit) || 0,
        credit: Number(foreign ? line.foreignCredit : line.credit) || 0 });
    }

    allTx.sort((a, b) => a.dateObj.getTime() - b.dateObj.getTime());

    let openingBal = 0;
    const periodTx: any[] = [];

    for (const tx of allTx) {
      if (fromQuery && tx.dateObj < fromQuery) {
        openingBal += tx.debit - tx.credit;
      } else if (!toQuery || tx.dateObj <= toQuery) {
        periodTx.push(tx);
      }
    }

    let running = openingBal;
    for (const tx of periodTx) {
      running += tx.debit - tx.credit;
      tx.runningBalance = Math.round(running * 100) / 100;
      tx.balanceDrCr = running >= 0 
        ? `${Math.abs(running).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Dr`
        : `${Math.abs(running).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`;
    }

    const totalDebits = periodTx.reduce((s, t) => s + t.debit, 0);
    const totalCredits = periodTx.reduce((s, t) => s + t.credit, 0);
    const closingBal = running;

    res.json({
      party: customer,
      partyType: 'Customer',
      currency: customer.currency || 'ZMW',
      period: {
        from: fromQuery ? formatToDMY(fromQuery) : (allTx[0] ? allTx[0].date : ''),
        to: toQuery ? formatToDMY(toQuery) : formatToDMY(new Date())
      },
      openingBalance: Math.round(openingBal * 100) / 100,
      openingBalanceDrCr: openingBal >= 0 
        ? `${Math.abs(openingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Dr`
        : `${Math.abs(openingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`,
      transactions: periodTx,
      totalDebits: Math.round(totalDebits * 100) / 100,
      totalCredits: Math.round(totalCredits * 100) / 100,
      netMovement: Math.round((totalDebits - totalCredits) * 100) / 100,
      closingBalance: Math.round(closingBal * 100) / 100,
      closingBalanceDrCr: closingBal >= 0
        ? `${Math.abs(closingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Dr`
        : `${Math.abs(closingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`
    });
  } catch (err: any) {
    console.error('Customer statement error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/suppliers/:id/statement', async (req, res) => {
  const { id } = req.params;
  try {
    const supplier = await prisma.suppliers.findUnique({ where: { id } });
    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    const formatToDMY = (d: Date | string | null | undefined): string => {
      if (!d) return '';
      const dt = new Date(d);
      if (isNaN(dt.getTime())) return '';
      const day = String(dt.getDate()).padStart(2, '0');
      const month = String(dt.getMonth() + 1).padStart(2, '0');
      const year = dt.getFullYear();
      return `${day}.${month}.${year}`;
    };

    const fromQuery = req.query.from ? new Date(String(req.query.from)) : null;
    const toQuery = req.query.to ? new Date(String(req.query.to)) : null;
    if (toQuery) toQuery.setHours(23, 59, 59, 999);

    const [invoices, payments, debitNotes] = await Promise.all([
      prisma.invoices.findMany({ where: { supplier_id: id }, orderBy: { created_at: 'asc' } }),
      prisma.payment.findMany({ where: { paidToContact: supplier.name }, orderBy: { createdAt: 'asc' } }),
      prisma.debitNote.findMany({ where: { supplierId: id }, orderBy: { createdAt: 'asc' } })
    ]);

    const allTx: any[] = [];
    for (const inv of invoices) {
      if (inv.status === 'Draft') continue;
      const invDate = inv.created_at || new Date();
      allTx.push({
        id: inv.id,
        dateObj: new Date(invDate),
        date: formatToDMY(invDate),
        transactionType: 'Purchase Invoice',
        reference: inv.reference || '',
        description: inv.description || '',
        debit: 0,
        credit: Number(inv.grand_total || 0)
      });
    }

    for (const p of payments) {
      const pDate = p.date || p.createdAt || new Date();
      allTx.push({
        id: p.id,
        dateObj: new Date(pDate),
        date: formatToDMY(pDate),
        transactionType: 'Payment',
        reference: p.reference || '',
        description: p.description || '',
        debit: Number(p.amount || 0),
        credit: 0
      });
    }

    for (const dn of debitNotes) {
      if (['Draft', 'Cancelled', 'Void'].includes(dn.status)) continue;
      const dnDate = dn.issueDate || dn.createdAt || new Date();
      allTx.push({
        id: dn.id,
        dateObj: new Date(dnDate),
        date: formatToDMY(dnDate),
        transactionType: 'Debit Note',
        reference: dn.reference || '',
        description: dn.description || '',
        debit: Number(dn.amount || (dn as any).grandTotal || 0),
        credit: 0
      });
    }

    const journals = await prisma.journalEntryLine.findMany({ where: { supplierId: id }, include: { journal: true } });
    for (const line of journals) {
      const date = line.journal.date;
      const foreign = currencyCode(supplier.currency) !== 'ZMW';
      allTx.push({ id: line.journalId, dateObj: new Date(date), date: formatToDMY(date),
        transactionType: 'Journal Entry', reference: line.journal.reference,
        description: line.description || line.journal.description || '',
        debit: Number(foreign ? line.foreignDebit : line.debit) || 0,
        credit: Number(foreign ? line.foreignCredit : line.credit) || 0 });
    }

    allTx.sort((a, b) => a.dateObj.getTime() - b.dateObj.getTime());

    let openingBal = 0; // Credit positive
    const periodTx: any[] = [];

    for (const tx of allTx) {
      if (fromQuery && tx.dateObj < fromQuery) {
        openingBal += tx.credit - tx.debit;
      } else if (!toQuery || tx.dateObj <= toQuery) {
        periodTx.push(tx);
      }
    }

    let running = openingBal;
    for (const tx of periodTx) {
      running += tx.credit - tx.debit;
      tx.runningBalance = Math.round(running * 100) / 100;
      tx.balanceDrCr = running >= 0
        ? `${Math.abs(running).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`
        : `${Math.abs(running).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Dr`;
    }

    const totalDebits = periodTx.reduce((s, t) => s + t.debit, 0);
    const totalCredits = periodTx.reduce((s, t) => s + t.credit, 0);
    const closingBal = running;

    res.json({
      party: supplier,
      partyType: 'Supplier',
      currency: supplier.currency || 'ZMW',
      period: {
        from: fromQuery ? formatToDMY(fromQuery) : (allTx[0] ? allTx[0].date : ''),
        to: toQuery ? formatToDMY(toQuery) : formatToDMY(new Date())
      },
      openingBalance: Math.round(openingBal * 100) / 100,
      openingBalanceDrCr: openingBal >= 0
        ? `${Math.abs(openingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`
        : `${Math.abs(openingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Dr`,
      transactions: periodTx,
      totalDebits: Math.round(totalDebits * 100) / 100,
      totalCredits: Math.round(totalCredits * 100) / 100,
      netMovement: Math.round((totalCredits - totalDebits) * 100) / 100,
      closingBalance: Math.round(closingBal * 100) / 100,
      closingBalanceDrCr: closingBal >= 0
        ? `${Math.abs(closingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`
        : `${Math.abs(closingBal).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Dr`
    });
  } catch (err: any) {
    console.error('Supplier statement error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/customers/:id', async (req, res) => {
  const { id } = req.params;
  const data = req.body;
  try {
    const result = await prisma.customer.update({
      where: { id },
      data: {
        code: data.code,
        name: data.name,
        email: data.email,
        currency: data.currency,
        billingAddress: data.billingAddress,
        deliveryAddress: data.deliveryAddress,
        tpin: data.tpin,
        division: data.division,
        salesPerson: data.salesPerson,
        creditDays: data.creditDays ? parseInt(data.creditDays.toString()) : undefined,
        creditLimit: data.creditLimit ? parseFloat(data.creditLimit.toString()) : undefined,
        documentation: data.documentation,
        inactive: data.inactive,
        status: data.status
      }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/items', async (req, res) => {
  try {
    const items = await prisma.item.findMany();
    const quantities = await loadQuantityPositions(prisma);
    const unitCosts = await prisma.inventoryUnitCost.findMany({
      orderBy: [
        { date: 'desc' },
        { createdAt: 'desc' }
      ]
    });
    
    // Build a map of itemId -> latest unitCost
    const latestCostMap = new Map<string, number>();
    for (const cost of unitCosts) {
      if (!latestCostMap.has(cost.itemId)) {
        latestCostMap.set(cost.itemId, Number(cost.unitCost) || 0);
      }
    }
    
    const itemsWithAvgCost = items.map(item => {
      const avgCost = latestCostMap.get(item.id) || Number(item.purchasePrice || 0);
      const qtyOnHandVal = Number(item.qtyOnHand) || 0;
      return {
        ...item,
        ...(quantities.items.get(item.id) || { qtyToDeliver: 0, qtyToReceive: 0, qtyOnOrder: 0 }),
        avgCost,
        averageCost: avgCost,
        totalValue: Number(item.qtyOwned) * avgCost
      };
    });
    
    res.json(itemsWithAvgCost);
  } catch (err: any) {
    console.error('Error fetching items:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/items/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const item = await prisma.item.findUnique({
      where: { id }
    });
    if (!item) return res.status(404).json({ error: 'Item not found' });
    
    const latestCost = await prisma.inventoryUnitCost.findFirst({
      where: { itemId: item.id },
      orderBy: [
        { date: 'desc' },
        { createdAt: 'desc' }
      ]
    });
    
    const avgCost = latestCost ? (Number(latestCost.unitCost) || 0) : Number(item.purchasePrice || 0);
    const qtyOnHandVal = Number(item.qtyOnHand) || 0;
    
    res.json({
      ...item,
      avgCost,
      averageCost: avgCost,
      totalValue: Number(item.qtyOwned) * avgCost
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/items', async (req, res) => {
  const { itemCode, itemName, unitName, sellingPrice, purchasePrice, marginPercentage, qtyOnHand, description, imageUrl, category } = req.body;
  try {
    const openingQuantity = Number(qtyOnHand || 0);
    if (!Number.isFinite(openingQuantity) || openingQuantity < 0) return res.status(400).json({ error: 'Opening quantity must be nonnegative' });
    const result = await prisma.$transaction(async (tx) => {
    const saved = await tx.item.create({
      data: { itemCode, itemName, unitName, sellingPrice, purchasePrice, marginPercentage: marginPercentage ? Number(marginPercentage) : 0, qtyOnHand: openingQuantity, qtyOwned: openingQuantity, description, imageUrl, category }
    });

    if (openingQuantity > 0) {
      const location = await tx.location.upsert({ where: { name: 'Main Warehouse' }, create: { name: 'Main Warehouse' }, update: {} });
      await tx.stockLedger.create({ data: { itemId: saved.id, locationId: location.id, qtyChange: openingQuantity, transactionType: 'Opening Balance', dimension: 'both' } });
    }
    if (purchasePrice !== undefined) {
      await tx.inventoryUnitCost.create({
        data: {
          itemId: saved.id,
          itemName: saved.itemName,
          unitCost: purchasePrice,
          marginPercent: marginPercentage ? Number(marginPercentage) : 0,
          minSellingPrice: sellingPrice || 0,
          category: saved.category,
          division: 'WAREHOUSE'
        }
      });
    }

    return saved;
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/items/:id', async (req, res) => {
  const { id } = req.params;
  const { itemCode, itemName, unitName, sellingPrice, purchasePrice, marginPercentage, qtyOnHand, description, imageUrl, category } = req.body;
  try {
    const oldItem = await prisma.item.findUnique({ where: { id } });
    
    const result = await prisma.item.update({
      where: { id },
      data: { itemCode, itemName, unitName, sellingPrice, purchasePrice, marginPercentage: marginPercentage ? Number(marginPercentage) : 0, qtyOnHand, description, imageUrl, category }
    });

    if (oldItem && purchasePrice !== undefined && Number(oldItem.purchasePrice) !== Number(purchasePrice)) {
      await prisma.inventoryUnitCost.create({
        data: {
          itemId: result.id,
          itemName: result.itemName,
          unitCost: purchasePrice,
          marginPercent: marginPercentage ? Number(marginPercentage) : (Number(oldItem.marginPercentage) || 0),
          minSellingPrice: sellingPrice || result.sellingPrice || 0,
          category: result.category,
          division: 'WAREHOUSE'
        }
      });
    }
    
    const latestCost = await prisma.inventoryUnitCost.findFirst({
      where: { itemId: result.id },
      orderBy: [
        { date: 'desc' },
        { createdAt: 'desc' }
      ]
    });
    
    const avgCost = latestCost ? (Number(latestCost.unitCost) || 0) : (Number(result.purchasePrice) || 0);
    const qtyOnHandVal = Number(result.qtyOnHand) || 0;
    
    res.json({
      ...result,
      avgCost,
      totalValue: qtyOnHandVal * avgCost
    });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/items/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.item.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err: any) {
    console.error('Error deleting item:', err);
    if (err.code === 'P2003') {
      return res.status(400).json({ error: 'Cannot delete item because it is referenced in transactions or other records.' });
    }
    res.status(500).json({ error: err.message || 'Failed to delete item' });
  }
});

// --- DIVISIONS ---
app.get('/api/divisions', async (req, res) => {
  try {
    const divisions = await prisma.division.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(divisions);
  } catch (err: any) {
    console.error('Error fetching divisions:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/divisions', async (req, res) => {
  const { name, description } = req.body;
  try {
    const result = await prisma.division.create({
      data: { name, description }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/divisions/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.division.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- UNITS OF MEASURE ---
app.get('/api/units', async (req, res) => {
  try {
    const units = await prisma.unit.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(units);
  } catch (err: any) {
    console.error('Error fetching units:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/units', async (req, res) => {
  const { name, description } = req.body;
  try {
    const result = await prisma.unit.create({
      data: { name, description }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/units/:id', async (req, res) => {
  const { id } = req.params;
  const { name, description } = req.body;
  try {
    const result = await prisma.unit.update({
      where: { id },
      data: { name, description }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/units/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.unit.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- ITEM CATEGORIES ---
app.get('/api/item-categories', async (req, res) => {
  try {
    const categories = await prisma.itemCategory.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(categories);
  } catch (err: any) {
    console.error('Error fetching categories:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/item-categories', async (req, res) => {
  const { name, description, marginPercentage } = req.body;
  try {
    const result = await prisma.itemCategory.create({
      data: { name, description, marginPercentage: marginPercentage ? Number(marginPercentage) : 0 }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/item-categories/:id', async (req, res) => {
  const { id } = req.params;
  const { name, description, marginPercentage } = req.body;
  try {
    const result = await prisma.itemCategory.update({
      where: { id },
      data: { name, description, marginPercentage: marginPercentage ? Number(marginPercentage) : 0 }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/item-categories/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.itemCategory.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- INVENTORY UNIT COSTS ---
app.get('/api/inventory-unit-costs', async (req, res) => {
  try {
    const costs = await prisma.inventoryUnitCost.findMany({
      orderBy: { date: 'desc' }
    });
    res.json(costs);
  } catch (err: any) {
    console.error('Error fetching unit costs:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory-unit-costs', async (req, res) => {
  const { date, itemId, itemName, unitCost, marginPercent, minSellingPrice, category, division } = req.body;
  try {
    const result = await prisma.inventoryUnitCost.create({
      data: {
        date: parseDate(date) || new Date(),
        itemId,
        itemName,
        unitCost: parseFloat(unitCost) || 0,
        marginPercent: marginPercent !== undefined ? parseFloat(marginPercent) : null,
        minSellingPrice: parseFloat(minSellingPrice) || 0,
        category,
        division
      }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/inventory-unit-costs/:id', async (req, res) => {
  const { id } = req.params;
  const { date, itemId, itemName, unitCost, marginPercent, minSellingPrice, category, division } = req.body;
  try {
    const result = await prisma.inventoryUnitCost.update({
      where: { id },
      data: {
        date: parseDate(date),
        itemId,
        itemName,
        unitCost: parseFloat(unitCost) || 0,
        marginPercent: marginPercent !== undefined ? parseFloat(marginPercent) : null,
        minSellingPrice: parseFloat(minSellingPrice) || 0,
        category,
        division
      }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/inventory-unit-costs/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.inventoryUnitCost.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/inventory-unit-costs/bulk', async (req, res) => {
  const records = req.body;
  if (!Array.isArray(records)) {
    return res.status(400).json({ error: 'Payload must be an array of records' });
  }
  try {
    const items = await prisma.item.findMany();
    const itemMap = new Map(items.map(item => [item.itemCode.toLowerCase(), item]));
    const creations = [];
    for (const record of records) {
      const { date, itemCode, unitCost, marginPercent, minSellingPrice, division } = record;
      const item = itemMap.get((itemCode || '').toString().trim().toLowerCase());
      if (!item) continue;
      creations.push({
        date: parseDate(date) || new Date(),
        itemId: item.id,
        itemName: `${item.itemCode} - ${item.itemName}`,
        unitCost: parseFloat(unitCost) || 0,
        marginPercent: marginPercent !== undefined && marginPercent !== null ? parseFloat(marginPercent) : null,
        minSellingPrice: parseFloat(minSellingPrice) || 0,
        category: item.category || '',
        division: (division || 'WAREHOUSE').toString().toUpperCase().trim()
      });
    }
    if (creations.length > 0) {
      const result = await prisma.inventoryUnitCost.createMany({
        data: creations
      });
      res.json({ success: true, count: result.count });
    } else {
      res.json({ success: true, count: 0 });
    }
  } catch (err) {
    console.error('Error in bulk import:', err);
    res.status(500).json({ error: (err as Error).message });
  }
});

// --- SALES ---
app.get('/api/invoices', async (req, res) => {
  try {
    const invoices = await prisma.invoice.findMany({
      include: {
        customer: true,
        items: {
          include: {
            item: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(invoices);
  } catch (err: any) {
    console.error('Error fetching invoices:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/invoices/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { customer: true, items: { include: { item: true, tax_codes: true } } }
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    res.json(invoice);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/api/invoices/:id/transactions', async (req, res) => {
  try {
    const { id } = req.params;
    const invoice = await prisma.invoice.findFirst({
      where: { OR: [{ id }, { reference: id }] },
      include: { customer: true }
    });
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    const allocs: any[] = await listReceiptAllocations(prisma, undefined, invoice.id);
    const receiptIds: string[] = Array.from(new Set(allocs.map((a: any) => a.receiptId)));
    const receipts = receiptIds.length
      ? await prisma.receipt.findMany({ where: { id: { in: receiptIds } } })
      : [];
    const receiptMap: Record<string, any> = {};
    for (const r of receipts) receiptMap[r.id] = r;

    let running = Number(invoice.grandTotal || 0);
    const rows: any[] = [{
      id: invoice.id,
      date: invoice.issueDate,
      transaction: 'Sales Invoice',
      customer: invoice.customer?.name || '',
      description: invoice.reference,
      amount: Number(invoice.grandTotal || 0),
      balance: running
    }];
    for (const a of allocs) {
      running = Math.round((running - Number(a.amount)) * 100) / 100;
      const receipt = receiptMap[a.receiptId];
      rows.push({
        id: a.id,
        date: receipt?.date || a.createdAt,
        transaction: 'Receipt',
        customer: receipt?.paidByContact || invoice.customer?.name || '',
        description: receipt?.reference || 'Receipt allocation',
        amount: -Number(a.amount),
        balance: running
      });
    }
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/invoices', async (req, res) => {
  const { customerId, reference, items, grandTotal, balanceDue, docOptions, dueDate, issueDate, description, currency, exchangeRate } = req.body;
  try {
    await validateCustomFields(prisma, 'invoice', docOptions);
    await checkLockDate(prisma, issueDate);
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, issueDate, code));
    const result = await prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.create({
        data: {
          customerId,
          reference,
          grandTotal,
          balanceDue,
          status: req.body.status || 'Unpaid',
          currency: code,
          exchangeRate: rate,
          issueDate: parseDate(issueDate),
          dueDate: parseDate(dueDate),
          docOptions: { ...(docOptions || {}), description, currency: code, exchangeRate: rate },
          items: {
            create: await Promise.all((items || []).map(async (item: any) => {
              let taxCodeId = item.tax_code_id;
              if (!taxCodeId && item.taxCode) {
                const tc = await tx.tax_codes.findFirst({ where: { name: item.taxCode } });
                taxCodeId = tc?.id;
              }
              return {
                itemId: item.itemId,
                description: item.description,
                qty: Number(item.qty) || 0,
                unitPrice: Number(item.unitPrice) || 0,
                discount: item.discount ? Number(item.discount) : 0,
                division: item.division || 'General',
                tax_code_id: taxCodeId || null,
                totalAmount: Number(item.totalAmount) || 0
              };
            }))
          }
        },
        include: { items: true }
      });
      await postSalesInvoice(tx, invoice);
      return invoice;
    });
    res.json(result);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put('/api/invoices/:id', async (req, res) => {
  const { id } = req.params;
  const { customerId, reference, items, grandTotal, balanceDue, docOptions, dueDate, issueDate, description, currency, exchangeRate } = req.body;
  try {
    await validateCustomFields(prisma, 'invoice', docOptions);
    await checkLockDate(prisma, issueDate);
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, issueDate, code));
    const result = await prisma.$transaction(async (tx) => {
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      const invoice = await tx.invoice.update({
        where: { id },
        data: {
          customerId,
          reference,
          grandTotal,
          balanceDue,
          status: req.body.status || 'Unpaid',
          currency: code,
          exchangeRate: rate,
          issueDate: parseDate(issueDate),
          dueDate: parseDate(dueDate),
          docOptions: { ...(docOptions || {}), description, currency: code, exchangeRate: rate },
          items: {
            create: items.map((item: any) => ({
              itemId: item.itemId,
              description: item.description,
              qty: item.qty,
              unitPrice: item.unitPrice,
              discount: item.discount,
              division: item.division,
              tax_code_id: item.tax_code_id,
              totalAmount: item.totalAmount
            }))
          }
        },
        include: { items: true }
      });
      await postSalesInvoice(tx, invoice);
      return invoice;
    });
    res.json(result);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.patch('/api/invoices/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const result = await prisma.invoice.update({
      where: { id },
      data: { status }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/invoices/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const inv = await prisma.invoice.findUnique({ where: { id }, include: { items: true } });
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    await syncSalesInvoiceStock(prisma, id, [], true);
    await reverseJournal(prisma, id);
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: id } });
    await prisma.invoice.delete({ where: { id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Sales Quotes
app.get('/api/quotes', async (req, res) => {
  try {
    const quotes = await prisma.salesQuote.findMany({
      include: { customer: true, items: { include: { item: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(quotes);
  } catch (err: any) {
    console.error('Error fetching quotes:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/quotes/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const quote = await prisma.salesQuote.findUnique({
      where: { id },
      include: { customer: true, items: { include: { item: true } } }
    });
    if (!quote) return res.status(404).json({ error: 'Quote not found' });
    res.json(quote);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/quotes', async (req, res) => {
  const { customerId, reference, items, amount, currency, exchangeRate, description, billingAddress, expiryDays, docOptions, issueDate, status } = req.body;
  try {
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, issueDate, code));
    const result = await prisma.salesQuote.create({
      data: {
        customerId,
        reference,
        amount,
        currency: code,
        exchangeRate: rate,
        description,
        billingAddress,
        issueDate: issueDate ? new Date(issueDate) : undefined,
        status: status || 'Active',
        expiryDays: parseInt(expiryDays) || 30,
        docOptions: { ...(docOptions || {}), currency: code, exchangeRate: rate },
        items: {
          create: items.map((item: any) => ({
            itemId: item.itemId,
            description: item.description,
            qty: item.qty,
            unitPrice: item.unitPrice,
            discount: item.discount,
            division: item.division,
            taxCode: item.taxCode,
            totalAmount: item.totalAmount
          }))
        }
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('Error creating quote:', err);
    const unique = err?.code === 'P2002' || /unique constraint/i.test(String(err?.message || ''));
    res.status(unique ? 409 : 500).json({
      error: unique ? 'Unique constraint failed on the fields: (reference)' : (err as Error).message
    });
  }
});


app.patch('/api/quotes/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const result = await prisma.salesQuote.update({
      where: { id },
      data: { status }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/quotes/:id', async (req, res) => {
  const { id } = req.params;
  const { customerId, reference, items, amount, currency, exchangeRate, description, billingAddress, expiryDays, docOptions, status } = req.body;
  try {
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, undefined, code));
    await prisma.quoteItem.deleteMany({ where: { quoteId: id } });
    const result = await prisma.salesQuote.update({
      where: { id },
      data: {
        customerId,
        reference,
        amount,
        currency: code,
        exchangeRate: rate,
        description,
        billingAddress,
        expiryDays: parseInt(expiryDays) || 30,
        docOptions: { ...(docOptions || {}), currency: code, exchangeRate: rate },
        status: status || 'Active',
        items: {
          create: items.map((item: any) => ({
            itemId: item.itemId,
            description: item.description,
            qty: item.qty,
            unitPrice: item.unitPrice,
            discount: item.discount,
            division: item.division,
            taxCode: item.taxCode,
            totalAmount: item.totalAmount
          }))
        }
      }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/quotes/:id/convert', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const quote = await tx.salesQuote.findUnique({
        where: { id },
        include: { items: true }
      });

      if (!quote) throw new Error('Quote not found');

      const order = await tx.salesOrder.create({
        data: {
          customerId: quote.customerId,
          reference: quote.reference,
          amount: Number(quote.amount),
          currency: quote.currency,
          description: quote.description,
          billingAddress: quote.billingAddress,
          orderDate: new Date(),
          expiryDate: (quote.issueDate && quote.expiryDays)
            ? new Date(new Date(quote.issueDate).getTime() + quote.expiryDays * 24 * 60 * 60 * 1000)
            : new Date(new Date().getTime() + 30 * 24 * 60 * 60 * 1000),
          status: 'Ordered',
          docOptions: quote.docOptions || {},
          items: {
            create: quote.items.map((item: any) => ({
              itemId: item.itemId,
              description: item.description,
              qty: Number(item.qty),
              unitPrice: Number(item.unitPrice),
              discount: Number(item.discount || 0),
              division: item.division,
              taxCode: item.taxCode,
              totalAmount: Number(item.totalAmount)
            }))
          }
        }
      });

      await tx.salesQuote.update({
        where: { id },
        data: { status: 'Accepted' }
      });

      return order;
    });

    res.json(result);
  } catch (err: any) {
    console.error('Conversion error:', err);
    if (err.code === 'P2002') {
      return res.status(400).json({ error: 'A sales order with this reference already exists.' });
    }
    res.status(500).json({ error: err.message || 'Failed to convert quote' });
  }
});

app.delete('/api/quotes/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.salesQuote.delete({ where: { id } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});


// Sales Orders
app.get('/api/orders', async (req, res) => {
  try {
    const orders = await prisma.salesOrder.findMany({
      include: { customer: true, items: { include: { item: true } } },
      orderBy: { createdAt: 'desc' }
    });
    const ordersWithQty = orders.map(o => ({
      ...o,
      qtyReserved: o.items.reduce((sum, item) => sum + Number(item.qty), 0)
    }));
    res.json(ordersWithQty);
  } catch (err: any) {
    console.error('Fetch orders error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const order = await prisma.salesOrder.findUnique({
      where: { id },
      include: { customer: true, items: { include: { item: true } } }
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const orderWithQty = {
      ...order,
      qtyReserved: order.items.reduce((sum, item) => sum + Number(item.qty), 0)
    };
    res.json(orderWithQty);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/api/orders', async (req, res) => {
  const { customerId, reference, items, amount, currency, description, billingAddress, docOptions, orderDate, expiryDate } = req.body;
  console.log('--- CREATE ORDER REQUEST ---');
  console.log('Body:', JSON.stringify(req.body, null, 2));
  try {
    console.log('Validating items...');
    if (!items || !Array.isArray(items)) throw new Error('Items must be an array');

    const prismaData: any = {
      customerId,
      reference,
      amount: Number(amount || 0),
      currency: currencyCode(currency) || 'ZMW',
      exchangeRate: currencyCode(currency) === 'ZMW' ? 1 : (Number(req.body.exchangeRate) || 1),
      expiryDate: expiryDate ? new Date(expiryDate) : undefined,
      description,
      billingAddress,
      orderDate: (orderDate && !isNaN(new Date(orderDate).getTime())) ? new Date(orderDate) : new Date(),
      docOptions: docOptions || {},
      items: {
        create: items.map((item: any, idx: number) => {
          if (!item.itemId) {
            console.error(`Item at index ${idx} is missing itemId`, item);
            throw new Error(`Item at index ${idx} is missing itemId`);
          }
          return {
            itemId: item.itemId,
            description: item.description,
            qty: Number(item.qty || 0),
            unitPrice: Number(item.unitPrice || 0),
            discount: Number(item.discount || 0),
            division: item.division || 'General',
            taxCode: item.taxCode || 'No tax',
            totalAmount: Number(item.totalAmount || 0)
          };
        })
      }
    };

    console.log('Sending to Prisma:', JSON.stringify(prismaData, (key, value) =>
      key === 'items' ? undefined : value, 2)); // Hide items to keep log clean
    console.log('Items count:', prismaData.items.create.length);

    const result = await prisma.salesOrder.create({
      data: prismaData
    });
    res.json(result);
  } catch (err: any) {
    console.error('CREATE ORDER ERROR:', err);
    res.status(500).json({ error: err.message, detailed: err });
  }
});

app.put('/api/orders/:id', async (req, res) => {
  const { id } = req.params;
  const { customerId, reference, items, amount, currency, description, billingAddress, docOptions, status, orderDate, expiryDate } = req.body;
  console.log('--- UPDATE ORDER REQUEST ---');
  console.log('ID:', id);
  console.log('Body:', JSON.stringify(req.body, null, 2));
  try {
    await prisma.quoteItem.deleteMany({ where: { orderId: id } });
    const result = await prisma.salesOrder.update({
      where: { id },
      data: {
        customerId,
        reference,
        amount: Number(amount),
        currency,
        description,
        billingAddress,
        status: status || 'Ordered',
        orderDate: orderDate ? new Date(orderDate) : undefined,
        expiryDate: expiryDate ? new Date(expiryDate) : undefined,
        docOptions: docOptions || {},
        items: {
          create: items.map((item: any) => ({
            itemId: item.itemId,
            description: item.description,
            qty: Number(item.qty),
            unitPrice: Number(item.unitPrice),
            discount: Number(item.discount || 0),
            division: item.division,
            taxCode: item.taxCode,
            totalAmount: Number(item.totalAmount)
          }))
        }
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('UPDATE ORDER ERROR:', err);
    res.status(500).json({ error: err.message, detailed: err });
  }
});

app.patch('/api/orders/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const result = await prisma.salesOrder.update({
      where: { id },
      data: { status }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Delivery Notes
app.get('/api/delivery-notes', async (req, res) => {
  try {
    const notes = await prisma.deliveryNote.findMany({
      include: {
        customer: true,
        items: { include: { item: true } }
      },
      orderBy: { timestamp: 'desc' }
    });
    res.json(notes);
  } catch (err: any) {
    console.error('Fetch delivery notes error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/delivery-notes/:id', async (req, res) => {
  try {
    const { id } = req.params;
    let note = await prisma.deliveryNote.findUnique({
      where: { id },
      include: {
        customer: true,
        items: { include: { item: true } }
      }
    });

    if (!note) {
      note = await prisma.deliveryNote.findUnique({
        where: { reference: id },
        include: {
          customer: true,
          items: { include: { item: true } }
        }
      });
    }

    if (!note) return res.status(404).json({ error: 'Delivery note not found' });
    res.json(note);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});



app.post('/api/delivery-notes', async (req, res) => {
  const { customerId, reference, items, description, inventoryLocation, deliveryDate, orderNumber, invoiceNumber, status, docOptions, customTitle, footer, columnLineNumber, deliveryAddress } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const dn = await tx.deliveryNote.create({
        data: {
          customerId,
          reference,
          description,
          deliveryAddress,
          inventoryLocation,
          deliveryDate: deliveryDate ? new Date(deliveryDate) : undefined,
          orderNumber,
          invoiceNumber,
          status: status || 'Pending',
          docOptions: docOptions || {},
          customTitle,
          footer,
          columnLineNumber,
          items: {
            create: items.map((item: any) => ({
              itemId: item.itemId,
              description: item.description,
              qty: Number(item.qty)
            }))
          }
        },
        include: { items: true }
      });

      // Deduct stock if marked as Delivered
      if (dn.status === 'Delivered') {
        for (const item of dn.items) {
          if (item.itemId) {
            await adjustItemInventory(item.itemId, -Number(item.qty), 'Delivery Note', dn.id, inventoryLocation, tx);
          }
        }
      }

      return dn;
    });

    res.json(result);
  } catch (err) {
    console.error('CREATE DELIVERY NOTE ERROR:', err);
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/delivery-notes/:id', async (req, res) => {
  console.log('PUT DELIVERY NOTE HIT:', req.params.id);
  const { id } = req.params;
  const { customerId, reference, items, description, inventoryLocation, deliveryDate, orderNumber, invoiceNumber, status, docOptions, customTitle, footer, columnLineNumber, deliveryAddress } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      // Resolve UUID if 'id' is a reference
      const existing = await tx.deliveryNote.findFirst({
        where: {
          OR: [
            { id: id.length === 36 ? id : undefined },
            { reference: id }
          ]
        },
        include: { items: true }
      });

      if (!existing) {
        throw new Error('Delivery note not found');
      }

      const targetId = existing.id;

      // 1. Revert old stock deduction if status was 'Delivered'
      if (existing.status === 'Delivered') {
        for (const item of existing.items) {
          if (item.itemId) {
            await tx.item.update({
              where: { id: item.itemId },
              data: { qtyOnHand: { increment: Number(item.qty) } }
            });
          }
        }
        await tx.stockLedger.deleteMany({ where: { sourceDocumentId: targetId } });
      }

      // Delete existing items ONLY if new items are provided
      if (items) {
        await tx.deliveryNoteItem.deleteMany({ where: { deliveryNoteId: targetId } });
      }

      // 2. Perform update
      const updatedDn = await tx.deliveryNote.update({
        where: { id: targetId },
        data: {
          customerId: customerId || existing.customerId,
          reference: reference || existing.reference,
          description: description !== undefined ? description : existing.description,
          deliveryAddress: deliveryAddress !== undefined ? deliveryAddress : existing.deliveryAddress,
          inventoryLocation: inventoryLocation !== undefined ? inventoryLocation : existing.inventoryLocation,
          deliveryDate: deliveryDate ? new Date(deliveryDate) : existing.deliveryDate,
          orderNumber: orderNumber !== undefined ? orderNumber : existing.orderNumber,
          invoiceNumber: invoiceNumber !== undefined ? invoiceNumber : existing.invoiceNumber,
          status: status || existing.status,
          docOptions: docOptions || existing.docOptions || {},
          customTitle: customTitle !== undefined ? customTitle : existing.customTitle,
          footer: footer !== undefined ? footer : existing.footer,
          columnLineNumber: columnLineNumber !== undefined ? columnLineNumber : existing.columnLineNumber,
          items: items ? {
            create: items.map((item: any) => ({
              itemId: item.itemId,
              description: item.description,
              qty: Number(item.qty)
            }))
          } : undefined
        },
        include: { items: true }
      });

      // 3. Apply new stock deduction if status is 'Delivered'
      if (updatedDn.status === 'Delivered') {
        for (const item of updatedDn.items) {
          if (item.itemId) {
            await adjustItemInventory(
              item.itemId,
              -Number(item.qty),
              'Delivery Note',
              updatedDn.id,
              updatedDn.inventoryLocation || inventoryLocation,
              tx
            );
          }
        }
      }

      return updatedDn;
    });

    res.json(result);
  } catch (err: any) {
    console.error('UPDATE DELIVERY NOTE ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- SUPPLIERS ---
app.get('/api/suppliers', async (req, res) => {
  try {
    const suppliers = await prisma.suppliers.findMany({
      include: {
        purchaseEnquiries: {
          select: { status: true }
        },
        purchaseOrders: {
          select: { status: true }
        },
        invoices: {
          select: { id: true, grand_total: true, status: true, docOptions: true }
        },
        goodsReceivedNotes: {
          select: { id: true }
        }
      },
      orderBy: { created_at: 'desc' }
    });
    const positions = await suppliersMoneyPositions(prisma, suppliers);
    const quantities = await loadQuantityPositions(prisma);
    const suppliersWithCounts = suppliers.map(supplier => {
      const pos = positions[supplier.id] || { debit: 0, debitBase: 0, advance: 0, advanceBase: 0, balance: 0, balanceBase: 0 };
      const activeEnquiries = (supplier.purchaseEnquiries || []).filter((q: any) => {
        const status = (q.status || '').toLowerCase();
        return status !== 'accepted' && status !== 'rejected';
      }).length;

      const activeOrders = (supplier.purchaseOrders || []).filter((o: any) => {
        const status = (o.status || '').toLowerCase();
        return status !== 'invoiced' && status !== 'rejected' && status !== 'closed';
      }).length;

      const grnsCount = (supplier.goodsReceivedNotes || []).length;
      const piGrnsCount = (supplier.invoices || []).filter((inv: any) => {
        const opts = inv.docOptions as any;
        return opts && opts.actAsGoodReceipt === true;
      }).length;

      return {
        ...supplier,
        ...(quantities.suppliers.get(supplier.id) || { qtyToReceive: 0, qtyOnOrder: 0 }),
        debit: pos.debit,
        debitBase: pos.debitBase,
        advance: pos.advance,
        advanceBase: pos.advanceBase,
        accountsPayable: pos.debit,
        balance: pos.balance,
        balanceBase: pos.balanceBase,
        purchaseEnquiries: activeEnquiries,
        purchaseOrders: activeOrders,
        purchaseInvoices: (supplier.invoices || []).length,
        goodsReceipts: grnsCount + piGrnsCount,
        debitNotes: 0, // Debit Notes model is currently missing from schema
        status: supplier.inactive ? 'Inactive' : (pos.balance < 0 ? 'Overpaid' : (pos.balance === 0 ? 'Paid' : 'Unpaid'))
      };
    });
    res.json(suppliersWithCounts);
  } catch (err: any) {
    console.error('Fetch suppliers error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/suppliers/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const supplier = await prisma.suppliers.findUnique({
      where: { id }
    });
    if (!supplier) {
      return res.status(404).json({ error: 'Supplier not found' });
    }
    const pos = await suppliersMoneyPositions(prisma, [supplier]);
    const money = pos[supplier.id] || { debit: 0, debitBase: 0, advance: 0, advanceBase: 0, balance: 0, balanceBase: 0 };
    res.json({
      ...supplier,
      debit: money.debit,
      debitBase: money.debitBase,
      advance: money.advance,
      advanceBase: money.advanceBase,
      accountsPayable: money.debit,
      balance: money.balance,
      balanceBase: money.balanceBase,
      status: supplier.inactive ? 'Inactive' : (money.balance < 0 ? 'Overpaid' : (money.balance === 0 ? 'Paid' : 'Unpaid'))
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/suppliers/:id/invoices', async (req, res) => {
  try {
    const invs = await prisma.invoices.findMany({
      where: { supplier_id: req.params.id },
      include: { suppliers: true },
      orderBy: { created_at: 'asc' }
    });
    const debitCredits = await purchaseDebitCredits(prisma);
    const allocs: any[] = await listPaymentAllocations(prisma);
    const paidMap: Record<string, number> = {};
    for (const a of allocs) {
      paidMap[String(a.invoiceId)] = Number(a.amount || 0);
    }
    res.json(invs.map((inv) => {
      const grand = Number(inv.grand_total || 0);
      const paid = paidMap[inv.id] || 0;
      const due = Math.max(0, Math.round((grand - paid - (debitCredits[inv.id] || 0)) * 100) / 100);
      return {
        id: inv.id,
        reference: inv.reference,
        issueDate: inv.created_at,
        dueDate: inv.due_date,
        grandTotal: grand,
        balanceDue: due,
        status: inv.status,
        currency: inv.currency || (inv.docOptions as any)?.currency || (inv.suppliers as any)?.currency?.split(' - ')[0] || 'ZMW',
        exchangeRate: Number((inv as any).exchangeRate || (inv.docOptions as any)?.exchangeRate || 1),
        supplierId: inv.supplier_id,
        supplierName: inv.suppliers?.name || ''
      };
    }));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Purchase invoice routes moved earlier

app.post('/api/suppliers', async (req, res) => {
  const { code, name, email, currency, billingAddress, status, division, tpin, controlAccount, bankDetails, bank_details, productCategories, product_categories } = req.body;
  try {
    const supplierCode = code || await generateNextReference('supplier');
    const result = await prisma.suppliers.create({
      data: {
        code: supplierCode,
        name,
        email,
        currency,
        billingAddress,
        status: status || 'Paid',
        division,
        tpin,
        controlAccount: controlAccount || 'Accounts Payable',
        bankDetails: bankDetails || bank_details || {},
        productCategories: productCategories || product_categories || []
      }
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.put('/api/suppliers/:id', async (req, res) => {
  const { id } = req.params;
  const { code, name, email, currency, billingAddress, status, division, tpin, inactive, controlAccount, bankDetails, bank_details, productCategories, product_categories } = req.body;
  try {
    const updateData: any = { code, name, email, currency, billingAddress, status, division, tpin, inactive, controlAccount };
    if (bankDetails !== undefined || bank_details !== undefined) {
      updateData.bankDetails = bankDetails !== undefined ? bankDetails : bank_details;
    }
    if (productCategories !== undefined || product_categories !== undefined) {
      updateData.productCategories = productCategories !== undefined ? productCategories : product_categories;
    }
    const result = await prisma.suppliers.update({
      where: { id },
      data: updateData
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.delete('/api/suppliers/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const hasOrders = await prisma.purchaseOrder.findFirst({ where: { supplierId: id } });
    const hasInvoices = await prisma.invoices.findFirst({ where: { supplier_id: id } });
    const hasGRNs = await prisma.goodsReceivedNote.findFirst({ where: { supplierId: id } });
    const hasEnquiries = await prisma.purchaseEnquiry.findFirst({ where: { supplierId: id } });

    if (hasOrders || hasInvoices || hasGRNs || hasEnquiries) {
      return res.status(400).json({ 
        error: 'Cannot delete supplier because it is associated with existing purchase orders, invoices, enquiries, or goods received notes.' 
      });
    }

    const result = await prisma.suppliers.delete({
      where: { id }
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- RECEIPTS ---
app.get('/api/receipts', async (req, res) => {
  try {
    const receipts = await prisma.receipt.findMany({
      orderBy: { date: 'desc' }
    });
    res.json(receipts);
  } catch (err: any) {
    console.error('Fetch receipts error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/receipts', async (req, res) => {
  const { reference, date, paidByContact, receivedInAccount, description, amount, currency, exchangeRate, status, items, allocations, division } = req.body;
  try {
    await checkLockDate(prisma, date);
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, date, code));
    const result = await prisma.$transaction(async (tx) => {
      const receipt = await tx.receipt.create({
        data: {
          reference: reference || await generateNextReference('receipt', tx),
          date: date ? new Date(date) : undefined,
          paidByContact,
          receivedInAccount,
          description,
          amount,
          currency: code,
          exchangeRate: rate,
          status: status || 'Completed',
          division: division || 'General',
          items: items || null
        }
      });
      await postReceipt(tx, receipt, allocations);
      return receipt;
    });
    res.json(result);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/receipts/:id', async (req, res) => {
  try {
    const receipt = await prisma.receipt.findUnique({
      where: { id: req.params.id }
    });
    if (!receipt) {
      return res.status(404).json({ error: 'Receipt not found' });
    }
    const allocations = await listReceiptAllocations(prisma, receipt.id);
    res.json({ ...receipt, allocations });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/receipts/:id', async (req, res) => {
  try {
    const { reference, date, paidByContact, receivedInAccount, description, amount, currency, exchangeRate, status, items, allocations, division } = req.body;
    await checkLockDate(prisma, date);
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, date, code));
    const updatedReceipt = await prisma.$transaction(async (tx) => {
      const receipt = await tx.receipt.update({
        where: { id: req.params.id },
        data: {
          reference,
          date: date ? new Date(date) : undefined,
          paidByContact,
          receivedInAccount,
          description,
          amount,
          currency: code,
          exchangeRate: rate,
          status: status || 'Completed',
          division: division || 'General',
          items: items || null
        }
      });
      await postReceipt(tx, receipt, allocations);
      return receipt;
    });
    res.json(updatedReceipt);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// --- TAX CODES ---
app.get('/api/tax-codes', async (req, res) => {
  try {
    const codes = await prisma.tax_codes.findMany();
    res.json(codes);
  } catch (err: any) {
    console.error('Fetch tax codes error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tax-codes', async (req, res) => {
  const { name, rate } = req.body;
  try {
    const code = await prisma.tax_codes.create({
      data: { name, rate: Number(rate) }
    });
    res.json(code);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tax-codes/:id', async (req, res) => {
  const { id } = req.params;
  const { name, rate } = req.body;
  try {
    const code = await prisma.tax_codes.update({
      where: { id },
      data: { name, rate: Number(rate) }
    });
    res.json(code);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tax-codes/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.tax_codes.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- REFERENCE GENERATION ---
app.get('/api/reference/next/:type', async (req, res) => {
  const { type } = req.params;
  try {
    const nextRef = await generateNextReference(type);
    res.json({ nextRef });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- FINANCE ---
app.get('/api/accounts', async (req, res) => {
  try {
    const accounts = await prisma.chartOfAccount.findMany({
      include: {
        ledgerEntries: true
      },
      orderBy: { code: 'asc' }
    });
    const accountsWithTypesAndBalances = accounts.map(a => {
      const sumDebit = a.ledgerEntries.reduce((sum, entry) => sum + Number(entry.debit || 0), 0);
      const sumCredit = a.ledgerEntries.reduce((sum, entry) => sum + Number(entry.credit || 0), 0);
      const foreignDebit = a.ledgerEntries.reduce((sum, entry) => sum + Number((entry as any).foreignDebit || 0), 0);
      const foreignCredit = a.ledgerEntries.reduce((sum, entry) => sum + Number((entry as any).foreignCredit || 0), 0);
      const balance = signedBalance(a.accountType, sumDebit, sumCredit);
      const foreignBalance = signedBalance(a.accountType, foreignDebit, foreignCredit);
      return { ...a, type: a.accountType, currency: (a as any).currency || 'ZMW', balance, balanceBase: balance, foreignBalance };
    });
    res.json(accountsWithTypesAndBalances);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/accounts/:id', async (req, res) => {
  try {
    const account = await prisma.chartOfAccount.findUnique({
      where: { id: req.params.id }
    });
    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }
    // Calculate balance on the fly since ViewBankAccountView uses it
    const entries = await prisma.ledgerEntry.findMany({
      where: { accountId: req.params.id }
    });
    const sumDebit = entries.reduce((sum, entry) => sum + Number(entry.debit || 0), 0);
    const sumCredit = entries.reduce((sum, entry) => sum + Number(entry.credit || 0), 0);
    const foreignDebit = entries.reduce((sum, entry) => sum + Number((entry as any).foreignDebit || 0), 0);
    const foreignCredit = entries.reduce((sum, entry) => sum + Number((entry as any).foreignCredit || 0), 0);
    const balance = signedBalance(account.accountType, sumDebit, sumCredit);
    const foreignBalance = signedBalance(account.accountType, foreignDebit, foreignCredit);
    res.json({
      ...account,
      type: account.accountType,
      currency: (account as any).currency || 'ZMW',
      balance,
      balanceBase: balance,
      foreignBalance,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/accounts/:id', async (req, res) => {
  try {
    const { name, code, type, isPaymentAccount, inactive, currency } = req.body;
    const data: any = {
      name: name != null ? String(name).trim() : undefined,
      accountType: type,
      isPaymentAccount,
      inactive
    };
    if (typeof code === 'string' && code.trim()) {
      data.code = code.trim();
    }
    if (currency) data.currency = currencyCode(currency);
    const result = await prisma.chartOfAccount.update({
      where: { id: req.params.id },
      data
    });
    res.json({ ...result, type: result.accountType });
  } catch (err: any) {
    console.error('Update account error:', err);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'An account with this code already exists. Use a different code.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/accounts/:id/ledger', async (req, res) => {
  try {
    const account = await prisma.chartOfAccount.findUnique({
      where: { id: req.params.id }
    });
    if (!account) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    const where: any = { accountId: req.params.id };
    if (from || to) {
      where.transactionDate = {};
      if (from && !isNaN(from.getTime())) where.transactionDate.gte = from;
      if (to && !isNaN(to.getTime())) where.transactionDate.lte = to;
    }

    const entries = await prisma.ledgerEntry.findMany({
      where,
      orderBy: [{ transactionDate: 'asc' }, { id: 'asc' }]
    });

    const docIds = entries.map(e => e.source_document_id).filter((id): id is string => Boolean(id));
    const contraEntries = docIds.length > 0 ? await prisma.ledgerEntry.findMany({
      where: {
        source_document_id: { in: docIds },
        accountId: { not: req.params.id }
      },
      include: {
        account: true
      }
    }) : [];

    const descriptions = new Map<string, string>();
    if (docIds.length) {
      const sources = await Promise.all([
        prisma.receipt.findMany({ where: { id: { in: docIds } } }),
        prisma.payment.findMany({ where: { id: { in: docIds } } }),
        prisma.interAccountTransfer.findMany({ where: { id: { in: docIds } } }),
        prisma.journalEntry.findMany({ where: { id: { in: docIds } } }),
        prisma.invoices.findMany({ where: { id: { in: docIds } } }),
        prisma.invoice.findMany({ where: { id: { in: docIds } } }),
      ]);
      for (const documents of sources) for (const doc of documents as any[]) descriptions.set(doc.id, doc.description || doc.docOptions?.description || '');
    }

    const contraByDoc: Record<string, string[]> = {};
    for (const ce of contraEntries) {
      if (ce.source_document_id) {
        if (!contraByDoc[ce.source_document_id]) contraByDoc[ce.source_document_id] = [];
        const label = (ce.account as any)?.name || (ce.account as any)?.code || 'Account';
        if (!contraByDoc[ce.source_document_id].includes(label)) {
          contraByDoc[ce.source_document_id].push(label);
        }
      }
    }

    const resolveDocumentUrls = (type: string | null, docId: string | null) => {
      if (!docId) return { viewUrl: null, editUrl: null };
      const t = (type || '').toLowerCase();
      if (t.includes('sales invoice') || t.includes('sales_invoice')) {
        return { viewUrl: `/sales-invoices/view/${docId}`, editUrl: `/sales-invoices/edit/${docId}` };
      }
      if (t.includes('purchase invoice') || t.includes('purchase_invoice')) {
        return { viewUrl: `/purchase-invoices/view/${docId}`, editUrl: `/purchase-invoices/edit/${docId}` };
      }
      if (t.includes('receipt')) {
        return { viewUrl: `/receipts/view/${docId}`, editUrl: `/receipts/edit/${docId}` };
      }
      if (t.includes('payment')) {
        return { viewUrl: `/payments/view/${docId}`, editUrl: `/payments/edit/${docId}` };
      }
      if (t.includes('transfer')) {
        return { viewUrl: `/inter-account-transfers/view/${docId}`, editUrl: `/inter-account-transfers/edit/${docId}` };
      }
      if (t.includes('credit note') || t.includes('credit_note')) {
        return { viewUrl: `/credit-notes/view/${docId}`, editUrl: `/credit-notes/edit/${docId}` };
      }
      if (t.includes('journal')) {
        return { viewUrl: `/journal-entries/view/${docId}`, editUrl: `/journal-entries/edit/${docId}` };
      }
      if (t.includes('expense')) {
        return { viewUrl: `/expense-claims`, editUrl: `/expense-claims/edit/${docId}` };
      }
      return { viewUrl: null, editUrl: null };
    };

    let running = 0;
    let foreignRunning = 0;
    const isAssetOrExpense = ['Asset', 'Expense'].includes(account.accountType);

    const mapped = entries.map((entry) => {
      const debit = Number(entry.debit || 0);
      const credit = Number(entry.credit || 0);
      const foreignDebit = Number((entry as any).foreignDebit || 0);
      const foreignCredit = Number((entry as any).foreignCredit || 0);

      if (isAssetOrExpense) {
        running += debit - credit;
        foreignRunning += foreignDebit - foreignCredit;
      } else {
        running += credit - debit;
        foreignRunning += foreignCredit - foreignDebit;
      }

      const contraList = entry.source_document_id ? contraByDoc[entry.source_document_id] : null;
      const contraAccount = contraList && contraList.length > 0 ? contraList.join(', ') : '—';
      const { viewUrl, editUrl } = resolveDocumentUrls(entry.transactionType, entry.source_document_id);

      return {
        id: entry.id,
        date: entry.transactionDate,
        transactionType: entry.transactionType,
        description: descriptions.get(entry.source_document_id) || '',
        sourceDocumentId: entry.source_document_id,
        contraAccount,
        viewUrl,
        editUrl,
        debit,
        credit,
        currency: (entry as any).currency || 'ZMW',
        exchangeRate: Number((entry as any).exchangeRate || 1),
        foreignDebit,
        foreignCredit,
        balance: Math.round(running * 100) / 100,
        foreignBalance: Math.round(foreignRunning * 100) / 100
      };
    });

    res.json({
      account: {
        ...account,
        type: account.accountType,
        currency: (account as any).currency || 'ZMW',
        balance: mapped.length ? mapped[mapped.length - 1].balance : 0,
        balanceBase: mapped.length ? mapped[mapped.length - 1].balance : 0,
        foreignBalance: signedBalance(
          account.accountType,
          entries.reduce((sum, e) => sum + Number((e as any).foreignDebit || 0), 0),
          entries.reduce((sum, e) => sum + Number((e as any).foreignCredit || 0), 0)
        ),
      },
      entries: mapped
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/trial-balance', async (req, res) => {
  try {
    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    const dateFilter: any = {};
    if (from && !isNaN(from.getTime())) dateFilter.gte = from;
    if (to && !isNaN(to.getTime())) dateFilter.lte = to;

    const accounts = await prisma.chartOfAccount.findMany({
      include: {
        ledgerEntries: Object.keys(dateFilter).length
          ? { where: { transactionDate: dateFilter } }
          : true
      },
      orderBy: { code: 'asc' }
    });

    const rows = accounts.map((account) => {
      const entries = account.ledgerEntries || [];
      const debit = entries.reduce((sum, e) => sum + Number(e.debit || 0), 0);
      const credit = entries.reduce((sum, e) => sum + Number(e.credit || 0), 0);
      return {
        id: account.id,
        code: account.code,
        name: account.name,
        accountType: account.accountType,
        debit: Math.round(debit * 100) / 100,
        credit: Math.round(credit * 100) / 100,
        balance: signedBalance(account.accountType, debit, credit)
      };
    });

    const totals = rows.reduce(
      (acc, row) => ({ debit: acc.debit + row.debit, credit: acc.credit + row.credit }),
      { debit: 0, credit: 0 }
    );

    res.json({
      from: from && !isNaN(from.getTime()) ? from : null,
      to: to && !isNaN(to.getTime()) ? to : null,
      rows,
      totals: {
        debit: Math.round(totals.debit * 100) / 100,
        credit: Math.round(totals.credit * 100) / 100
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ledger/backfill', async (_req, res) => {
  try {
    const result = await backfillUnpostedDocuments(prisma);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ledger/document/:id', async (req, res) => {
  try {
    const entries = await prisma.ledgerEntry.findMany({
      where: { source_document_id: req.params.id },
      include: { account: true },
      orderBy: { id: 'asc' }
    });
    res.json(entries.map((e: any) => ({
      id: e.id,
      transactionDate: e.transactionDate,
      transactionType: e.transactionType,
      accountCode: e.account?.code || '',
      accountName: e.account?.name || 'Account',
      debit: Number(e.debit || 0),
      credit: Number(e.credit || 0),
      currency: e.currency || 'ZMW',
      exchangeRate: Number(e.exchangeRate || 1),
      foreignDebit: Number(e.foreignDebit || 0),
      foreignCredit: Number(e.foreignCredit || 0)
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/accounting-nav-counts', async (_req, res) => {
  const safeCount = async (fn: () => Promise<number>) => {
    try {
      return await fn();
    } catch {
      return 0;
    }
  };

  try {
    const [bankAccounts, receipts, payments, transfers, expenseClaims] = await Promise.all([
      safeCount(() => prisma.chartOfAccount.count({ where: { isPaymentAccount: true } })),
      safeCount(() => prisma.receipt.count()),
      safeCount(() => prisma.payment.count()),
      safeCount(() => prisma.interAccountTransfer.count()),
      safeCount(() => prisma.expenseClaim.count()),
    ]);
    res.json({ bankAccounts, receipts, payments, transfers, expenseClaims });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/summary', async (req, res) => {
  try {
    const accounts = await prisma.chartOfAccount.findMany({
      include: {
        ledgerEntries: true
      },
      orderBy: { code: 'asc' }
    });

    const accountsWithBalances = accounts.map(account => {
      const entries = account.ledgerEntries || [];
      const sumDebit = entries.reduce((sum, entry) => sum + Number(entry.debit || 0), 0);
      const sumCredit = entries.reduce((sum, entry) => sum + Number(entry.credit || 0), 0);
      const balance = signedBalance(account.accountType, sumDebit, sumCredit);

      // We remove the raw entries so we don't send huge payloads
      const { ledgerEntries, ...accountData } = account;
      return { ...accountData, balance };
    });

    res.json(accountsWithBalances);
  } catch (err: any) {
    console.error('Summary API error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/counts', async (req, res) => {
  try {
    const [
      customers,
      suppliers,
      salesInvoices,
      salesQuotes,
      salesOrders,
      deliveryNotes,
      creditNotes,
      purchaseInvoices,
      purchaseOrders,
      purchaseQuotes,
      goodsReceivedNotes,
      debitNotes,
      receipts,
      payments,
      interAccountTransfers,
      expenseClaims,
      expenseClaimPayers,
      payslips,
      journalEntries,
      bankAccounts,
      employees,
      inventoryItems,
      inventoryTransfers,
      inventoryWriteOffs,
      fixedAssets
    ] = await Promise.all([
      prisma.customer.count().catch(() => 0),
      prisma.suppliers.count().catch(() => 0),
      prisma.invoice.count().catch(() => 0),
      prisma.salesQuote.count().catch(() => 0),
      prisma.salesOrder.count().catch(() => 0),
      prisma.deliveryNote.count().catch(() => 0),
      prisma.creditNote.count().catch(() => 0),
      prisma.invoices.count().catch(() => 0),
      prisma.purchaseOrder.count().catch(() => 0),
      prisma.purchaseEnquiry.count().catch(() => 0),
      prisma.goodsReceivedNote.count().catch(() => 0),
      prisma.debitNote.count().catch(() => 0),
      prisma.receipt.count().catch(() => 0),
      prisma.payment.count().catch(() => 0),
      prisma.interAccountTransfer.count().catch(() => 0),
      prisma.expenseClaim.count().catch(() => 0),
      prisma.expenseClaimPayer.count().catch(() => 0),
      prisma.payslip.count().catch(() => 0),
      prisma.journalEntry.count().catch(() => 0),
      prisma.chartOfAccount.count({ where: { isPaymentAccount: true } }).catch(() => 0),
      prisma.employee.count().catch(() => 0),
      prisma.item.count().catch(() => 0),
      prisma.inventoryTransfer.count().catch(() => 0),
      prisma.inventoryWriteOff.count().catch(() => 0),
      prisma.$queryRawUnsafe<{ count: string | number }[]>('SELECT COUNT(*)::int as count FROM finance.fixed_assets')
        .then((r: any) => Number(r[0]?.count) || 0)
        .catch(() => 0),
    ]);

    res.json({
      customers,
      suppliers,
      salesInvoices,
      salesQuotes,
      salesOrders,
      deliveryNotes,
      creditNotes,
      purchaseInvoices,
      purchaseOrders,
      purchaseQuotes,
      goodsReceivedNotes,
      debitNotes,
      receipts,
      payments,
      interAccountTransfers,
      expenseClaims,
      expenseClaimPayers,
      payslips,
      journalEntries,
      bankAccounts,
      employees,
      inventoryItems,
      inventoryTransfers,
      inventoryWriteOffs,
      fixedAssets,
      accounting: receipts + payments + interAccountTransfers + expenseClaims + payslips + journalEntries + bankAccounts,
      sales: customers + salesInvoices + salesQuotes + salesOrders + deliveryNotes + creditNotes,
      purchase: suppliers + purchaseInvoices + purchaseOrders + purchaseQuotes + goodsReceivedNotes + debitNotes,
      inventory: inventoryItems + inventoryTransfers + inventoryWriteOffs,
      master: employees
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bank-accounts', async (req, res) => {
  try {
    const accounts = await prisma.chartOfAccount.findMany({
      where: { isPaymentAccount: true },
      include: {
        ledgerEntries: true
      },
      orderBy: { name: 'asc' }
    });
    const accountsWithTypesAndBalances = accounts.map(a => {
      const sumDebit = a.ledgerEntries.reduce((sum, entry) => sum + Number(entry.debit || 0), 0);
      const sumCredit = a.ledgerEntries.reduce((sum, entry) => sum + Number(entry.credit || 0), 0);
      const foreignDebit = a.ledgerEntries.reduce((sum, entry) => sum + Number((entry as any).foreignDebit || 0), 0);
      const foreignCredit = a.ledgerEntries.reduce((sum, entry) => sum + Number((entry as any).foreignCredit || 0), 0);
      const balance = signedBalance(a.accountType, sumDebit, sumCredit);
      const foreignBalance = signedBalance(a.accountType, foreignDebit, foreignCredit);
      return { ...a, type: a.accountType, currency: (a as any).currency || 'ZMW', balance, balanceBase: balance, foreignBalance };
    });
    res.json(accountsWithTypesAndBalances);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/accounts', async (req, res) => {
  try {
    const { name, code, type, isPaymentAccount, currency } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Account name is required' });
    }
    const uniqueCode = (typeof code === 'string' && code.trim())
      ? code.trim()
      : `ACC-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const result = await prisma.chartOfAccount.create({
      data: {
        name: String(name).trim(),
        code: uniqueCode,
        accountType: type || 'Asset',
        isPaymentAccount: isPaymentAccount || false,
        currency: currencyCode(currency),
      }
    });
    res.json({ ...result, type: result.accountType, balance: 0 });
  } catch (err: any) {
    console.error('Create account error:', err);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'An account with this code already exists. Leave code blank or use a different code.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bank-accounts', async (req, res) => {
  try {
    const { name, code, type, isPaymentAccount, currency, bankDetails } = req.body;
    const uniqueCode = (typeof code === 'string' && code.trim()) ? code.trim() : `BNK-${Date.now()}`;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Account name is required' });
    }
    const result = await prisma.chartOfAccount.create({
      data: {
        name: String(name).trim(),
        code: uniqueCode,
        accountType: type || 'Asset',
        isPaymentAccount: isPaymentAccount ?? true,
        currency: currencyCode(currency),
        bankDetails: bankDetails || {},
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('Create bank account error:', err);
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'An account with this code already exists. Use a different code.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/bank-accounts/:id', async (req, res) => {
  try {
    const { name, code, type, isPaymentAccount, inactive, currency, bankDetails } = req.body;
    const dataToUpdate: any = {
      name,
      accountType: type,
      isPaymentAccount,
      inactive
    };
    if (code) {
      dataToUpdate.code = code;
    }
    if (currency) dataToUpdate.currency = currencyCode(currency);
    if (bankDetails !== undefined) dataToUpdate.bankDetails = bankDetails;
    const result = await prisma.chartOfAccount.update({
      where: { id: req.params.id },
      data: dataToUpdate
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/bank-accounts/:id', async (req, res) => {
  try {
    await prisma.chartOfAccount.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err: any) {
    // If it's linked to transactions, it will throw a foreign key error
    if (err.code === 'P2003') {
      return res.status(400).json({ error: 'Cannot delete bank account because it has associated transactions.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// --- BANK RECONCILIATION ---
app.get('/api/bank-accounts/:id/reconciliation', async (req, res) => {
  const { id } = req.params;
  const statementDateStr = req.query.statementDate ? String(req.query.statementDate) : new Date().toISOString().slice(0, 10);
  const statementBalance = Number(req.query.statementBalance || 0);

  try {
    const account = await prisma.chartOfAccount.findUnique({ where: { id } });
    if (!account) return res.status(404).json({ error: 'Bank account not found' });

    const stmtDate = new Date(statementDateStr);
    stmtDate.setHours(23, 59, 59, 999);

    const [receipts, payments, transfers, ledger] = await Promise.all([
      prisma.receipt.findMany({ where: { receivedInAccount: account.name }, orderBy: { date: 'asc' } }),
      prisma.payment.findMany({ where: { paidFromAccount: account.name }, orderBy: { date: 'asc' } }),
      prisma.interAccountTransfer.findMany({
        where: { OR: [{ paidFromAccount: account.name }, { receivedInAccount: account.name }] },
        orderBy: { date: 'asc' }
      }),
      prisma.ledgerEntry.findMany({
        where: { accountId: id, transactionDate: { lte: stmtDate } }
      })
    ]);

    const toDMY = (d: any) => {
      if (!d) return '';
      const dt = new Date(d);
      if (isNaN(dt.getTime())) return '';
      const day = String(dt.getDate()).padStart(2, '0');
      const month = String(dt.getMonth() + 1).padStart(2, '0');
      return `${day}.${month}.${dt.getFullYear()}`;
    };

    const bookBalance = ledger.reduce((sum, e) => sum + (Number(e.debit) || 0) - (Number(e.credit) || 0), 0);

    const transactions: any[] = [];
    let unclearedDepositsTotal = 0;
    let unclearedPaymentsTotal = 0;
    let clearedDepositsTotal = 0;
    let clearedPaymentsTotal = 0;

    for (const r of receipts) {
      const rDate = r.date || r.createdAt;
      const isCleared = !!r.cleared;
      const amount = Number(r.amount || 0);

      if (isCleared) {
        clearedDepositsTotal += amount;
      } else {
        unclearedDepositsTotal += amount;
      }

      transactions.push({
        id: r.id,
        type: 'Receipt',
        dateObj: new Date(rDate),
        date: toDMY(rDate),
        reference: r.reference || '',
        contact: r.paidByContact || '',
        description: r.description || '',
        debit: amount,
        credit: 0,
        cleared: isCleared,
        clearedDate: r.clearedDate ? toDMY(r.clearedDate) : (isCleared ? toDMY(rDate) : '')
      });
    }

    for (const p of payments) {
      const pDate = p.date || p.createdAt;
      const isCleared = !!p.cleared;
      const amount = Number(p.amount || 0);

      if (isCleared) {
        clearedPaymentsTotal += amount;
      } else {
        unclearedPaymentsTotal += amount;
      }

      transactions.push({
        id: p.id,
        type: 'Payment',
        dateObj: new Date(pDate),
        date: toDMY(pDate),
        reference: p.reference || '',
        contact: p.paidToContact || '',
        description: p.description || '',
        debit: 0,
        credit: amount,
        cleared: isCleared,
        clearedDate: p.clearedDate ? toDMY(p.clearedDate) : (isCleared ? toDMY(pDate) : '')
      });
    }

    for (const t of transfers) {
      const tDate = t.date;
      const isCleared = !!(t as any).cleared;
      const isReceived = t.receivedInAccount === account.name;
      const amount = Number(isReceived ? (t.receivedAmount || t.amount) : (t.paidAmount || t.amount));

      if (isReceived) {
        if (isCleared) clearedDepositsTotal += amount;
        else unclearedDepositsTotal += amount;
      } else {
        if (isCleared) clearedPaymentsTotal += amount;
        else unclearedPaymentsTotal += amount;
      }

      transactions.push({
        id: t.id,
        type: 'Transfer',
        dateObj: new Date(tDate),
        date: toDMY(tDate),
        reference: t.reference || '',
        contact: isReceived ? `Transfer from ${t.paidFromAccount}` : `Transfer to ${t.receivedInAccount}`,
        description: t.description || '',
        debit: isReceived ? amount : 0,
        credit: isReceived ? 0 : amount,
        cleared: isCleared,
        clearedDate: (t as any).clearedDate ? toDMY((t as any).clearedDate) : (isCleared ? toDMY(tDate) : '')
      });
    }

    transactions.sort((a, b) => a.dateObj.getTime() - b.dateObj.getTime());

    const clearedBalance = Math.round((bookBalance + unclearedPaymentsTotal - unclearedDepositsTotal) * 100) / 100;
    const discrepancy = Math.round((statementBalance - clearedBalance) * 100) / 100;

    res.json({
      account,
      statementDate: statementDateStr,
      statementDateFormatted: toDMY(stmtDate),
      statementBalance: Math.round(statementBalance * 100) / 100,
      bookBalance: Math.round(bookBalance * 100) / 100,
      unclearedDeposits: Math.round(unclearedDepositsTotal * 100) / 100,
      unclearedPayments: Math.round(unclearedPaymentsTotal * 100) / 100,
      clearedBalance,
      discrepancy,
      isBalanced: Math.abs(discrepancy) < 0.005,
      transactions
    });
  } catch (err: any) {
    console.error('Reconciliation fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/bank-accounts/:id/reconcile-line', async (req, res) => {
  const { type, id: lineId, cleared, clearedDate } = req.body;
  try {
    const parseDate = (d: any) => {
      if (!d) return null;
      if (typeof d === 'string' && d.includes('.')) {
        const parts = d.split('.');
        if (parts.length === 3) return new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
      }
      return new Date(d);
    };

    const dateVal = cleared ? (clearedDate ? parseDate(clearedDate) : new Date()) : null;

    if (type === 'Receipt') {
      await prisma.receipt.update({
        where: { id: lineId },
        data: { cleared: !!cleared, clearedDate: dateVal }
      });
    } else if (type === 'Payment') {
      await prisma.payment.update({
        where: { id: lineId },
        data: { cleared: !!cleared, clearedDate: dateVal }
      });
    } else if (type === 'Transfer') {
      await prisma.interAccountTransfer.update({
        where: { id: lineId },
        data: { cleared: !!cleared, clearedDate: dateVal }
      });
    }

    res.json({ success: true, cleared, clearedDate: dateVal });
  } catch (err: any) {
    console.error('Reconciliation line update error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bank-accounts/:id/bulk-reconcile', async (req, res) => {
  const { lines } = req.body; // Array of { type, id, cleared, clearedDate }
  try {
    const parseDate = (d: any) => {
      if (!d) return null;
      if (typeof d === 'string' && d.includes('.')) {
        const parts = d.split('.');
        if (parts.length === 3) return new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
      }
      return new Date(d);
    };

    if (Array.isArray(lines)) {
      for (const line of lines) {
        const dateVal = line.cleared ? (line.clearedDate ? parseDate(line.clearedDate) : new Date()) : null;
        if (line.type === 'Receipt') {
          await prisma.receipt.update({
            where: { id: line.id },
            data: { cleared: !!line.cleared, clearedDate: dateVal }
          });
        } else if (line.type === 'Payment') {
          await prisma.payment.update({
            where: { id: line.id },
            data: { cleared: !!line.cleared, clearedDate: dateVal }
          });
        } else if (line.type === 'Transfer') {
          await prisma.interAccountTransfer.update({
            where: { id: line.id },
            data: { cleared: !!line.cleared, clearedDate: dateVal }
          });
        }
      }
    }
    res.json({ success: true, updated: lines?.length || 0 });
  } catch (err: any) {
    console.error('Bulk reconcile error:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- MASTER ---
app.get('/api/divisions', async (req, res) => {
  try {
    const divisions = await prisma.division.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(divisions);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/divisions', async (req, res) => {
  try {
    const result = await prisma.division.create({ data: req.body });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/divisions/:id', async (req, res) => {
  try {
    await prisma.division.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/tax-codes', async (req, res) => {
  try {
    const codes = await prisma.tax_codes.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(codes);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- INVENTORY ---
app.get('/api/locations', async (req, res) => {
  try {
    const locations = await prisma.location.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(locations);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/locations', async (req, res) => {
  const { name, code } = req.body;
  try {
    const result = await prisma.location.create({
      data: {
        name,
        code: code || undefined
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('CREATE LOCATION ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/locations/:id', async (req, res) => {
  const { id } = req.params;
  const { name, code } = req.body;
  try {
    const result = await prisma.location.update({
      where: { id },
      data: {
        name,
        code: code !== undefined ? code : undefined
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('UPDATE LOCATION ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/locations/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.location.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (err: any) {
    console.error('DELETE LOCATION ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory-transfers', async (req, res) => {
  try {
    const transfers = await prisma.inventoryTransfer.findMany({
      include: { items: true },
      orderBy: { createdAt: 'desc' }
    });
    res.json(transfers);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory-transfers/:id', async (req, res) => {
  try {
    const transfer = await prisma.inventoryTransfer.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });
    if (!transfer) return res.status(404).json({ error: 'Transfer not found' });

    // Find internal delivery note id if exists
    const dn = await prisma.deliveryNote.findFirst({
      where: { reference: `INTDN-${transfer.reference}` }
    });

    // Find internal GRN id if exists
    const grn = await prisma.goodsReceivedNote.findFirst({
      where: { reference: `INTGRN-${transfer.reference}` }
    });

    res.json({
      ...transfer,
      deliveryNoteId: dn ? dn.id : null,
      goodsReceivedNoteId: grn ? grn.id : null
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

const adjustTransferInventoryAndDocuments = async (
  transferId: string,
  oldStatus: string,
  newStatus: string,
  tx: any
) => {
  console.log(`[TRANSFER ADJUST] ID=${transferId}, OldStatus=${oldStatus}, NewStatus=${newStatus}`);
  
  const transfer = await tx.inventoryTransfer.findUnique({
    where: { id: transferId },
    include: { items: true }
  });
  if (!transfer) return;

  const isNewDispatched = ['Ready to Dispatch', 'Sent', 'Received'].includes(newStatus || '');
  const isNewReceived = (newStatus === 'Received');

  // 1. Always delete old Transfer Out stock ledger entries for this transfer (so they can be rebuilt)
  await tx.stockLedger.deleteMany({
    where: {
      sourceDocumentId: transferId,
      transactionType: 'Transfer Out'
    }
  });

  // 2. Always delete old internal Delivery Note if it exists (AND REVERT ITS STOCK DEDUCTION)
  const dnRef = `INTDN-${transfer.reference}`;
  const existingDn = await tx.deliveryNote.findFirst({ 
    where: { reference: dnRef },
    include: { items: true } 
  });
  if (existingDn) {
    for (const item of existingDn.items) {
      if (item.itemId) {
        // Revert the decrement that happened when the delivery note was created
        await tx.item.update({
          where: { id: item.itemId },
          data: { qtyOnHand: { increment: Number(item.qty) } }
        });
      }
    }
    await tx.deliveryNoteItem.deleteMany({ where: { deliveryNoteId: existingDn.id } });
    await tx.deliveryNote.delete({ where: { id: existingDn.id } });
    console.log(`[TRANSFER ADJUST] Deleted old internal Delivery Note ${dnRef} and reverted stock`);
  }

  // 3. Always delete old internal GRN and its stock ledger entries if it exists (AND REVERT ITS STOCK ADDITION)
  const grnRef = `INTGRN-${transfer.reference}`;
  const existingGrn = await tx.goodsReceivedNote.findFirst({ 
    where: { reference: grnRef },
    include: { items: true } 
  });
  if (existingGrn) {
    for (const item of existingGrn.items) {
      if (item.itemId) {
        // Revert the increment that happened when the GRN was created
        await tx.item.update({
          where: { id: item.itemId },
          data: { qtyOnHand: { decrement: Number(item.qty) } }
        });
      }
    }
    await tx.stockLedger.deleteMany({ where: { sourceDocumentId: existingGrn.id } });
    await tx.goodsReceivedNoteItem.deleteMany({ where: { goodsReceivedNoteId: existingGrn.id } });
    await tx.goodsReceivedNote.delete({ where: { id: existingGrn.id } });
    console.log(`[TRANSFER ADJUST] Deleted old internal GRN ${grnRef} and reverted stock`);
  }

  // 4. Resolve the current items to prepare for recreation
  const resolvedItems = [];
  for (const item of transfer.items) {
    const resolvedItem = await tx.item.findFirst({
      where: {
        OR: [
          { id: item.inventoryItem.length === 36 ? item.inventoryItem : undefined },
          { itemCode: item.inventoryItem },
          { itemName: item.inventoryItem },
          { itemCode: item.inventoryItem.split(' - ')[0] }
        ]
      }
    });
    if (resolvedItem) {
      resolvedItems.push({
        id: resolvedItem.id,
        itemCode: resolvedItem.itemCode,
        itemName: resolvedItem.itemName,
        qty: Number(item.qty),
        description: item.inventoryItem
      });
    }
  }

  // Find a default customer and supplier to satisfy DB constraints
  const firstCustomer = await tx.customer.findFirst();
  const firstSupplier = await tx.suppliers.findFirst();

  // 5. Create new Delivery Note and record Transfer Out if currently dispatched
  if (isNewDispatched) {
    if (!firstCustomer) {
      throw new Error('No customer found in the database. Cannot create internal Delivery Note.');
    }

    // Create Internal Delivery Note
    await tx.deliveryNote.create({
      data: {
        customerId: firstCustomer.id,
        reference: dnRef,
        description: `Internal Delivery Note for Transfer ${transfer.reference}`,
        inventoryLocation: transfer.fromLocation,
        status: 'Pending', // Keeps it from triggering its own stock ledger entries
        items: {
          create: resolvedItems.map(ri => ({
            itemId: ri.id,
            qty: ri.qty,
            description: ri.description
          }))
        }
      }
    });
    console.log(`[TRANSFER ADJUST] Created new internal Delivery Note ${dnRef}`);

    // Decrement stock from source location
    for (const ri of resolvedItems) {
      await adjustItemInventory(ri.id, -ri.qty, 'Transfer Out', transferId, transfer.fromLocation, tx);
    }
  }

  // 6. Create new GRN (which automatically adjusts stock) if currently received
  if (isNewReceived) {
    if (!firstSupplier) {
      throw new Error('No supplier found in the database. Cannot create internal GRN.');
    }

    const createdGrn = await tx.goodsReceivedNote.create({
      data: {
        supplierId: firstSupplier.id,
        reference: grnRef,
        description: `Internal GRN for Transfer ${transfer.reference}`,
        inventoryLocation: transfer.toLocation,
        status: 'Received',
        items: {
          create: resolvedItems.map(ri => ({
            itemId: ri.id,
            qty: ri.qty,
            description: ri.description
          }))
        }
      },
      include: { items: true }
    });
    console.log(`[TRANSFER ADJUST] Created new internal GRN ${grnRef}`);

    // Apply stock increment at the destination location via the GRN
    for (const item of createdGrn.items) {
      if (item.itemId) {
        await adjustItemInventory(item.itemId, Number(item.qty), 'GRN', createdGrn.id, transfer.toLocation, tx);
      }
    }
  }
};

app.post('/api/inventory-transfers', async (req, res) => {
  const { reference, date, fromLocation, toLocation, description, status, items } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const transfer = await tx.inventoryTransfer.create({
        data: {
          reference,
          date: parseDate(date),
          fromLocation,
          toLocation,
          description,
          status: status || 'Draft',
          items: {
            create: items.map((item: any) => ({
              inventoryItem: item.inventoryItem,
              qty: Number(item.qty)
            }))
          }
        },
        include: { items: true }
      });

      await adjustTransferInventoryAndDocuments(transfer.id, 'Draft', status || 'Draft', tx);

      return transfer;
    });

    res.json(result);
  } catch (err: any) {
    console.error('CREATE TRANSFER ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/inventory-transfers/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const existing = await prisma.inventoryTransfer.findUnique({
      where: { id }
    });

    if (!existing) {
      return res.status(404).json({ error: 'Transfer not found' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const updatedTransfer = await tx.inventoryTransfer.update({
        where: { id },
        data: { status: status || 'Draft' },
        include: { items: true }
      });

      await adjustTransferInventoryAndDocuments(id, existing.status || 'Draft', status || 'Draft', tx);

      return updatedTransfer;
    });

    res.json(result);
  } catch (err: any) {
    console.error('PATCH TRANSFER ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/inventory-transfers/:id', async (req, res) => {
  const { id } = req.params;
  const { reference, date, fromLocation, toLocation, description, status, items } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.inventoryTransfer.findUnique({
        where: { id },
        include: { items: true }
      });

      if (!existing) {
        throw new Error('Transfer not found');
      }

      await tx.inventoryTransferItem.deleteMany({ where: { inventoryTransferId: id } });

      const updatedTransfer = await tx.inventoryTransfer.update({
        where: { id },
        data: {
          reference,
          date: parseDate(date),
          fromLocation,
          toLocation,
          description,
          status: status || 'Draft',
          items: {
            create: items.map((item: any) => ({
              inventoryItem: item.inventoryItem,
              qty: Number(item.qty)
            }))
          }
        },
        include: { items: true }
      });

      await adjustTransferInventoryAndDocuments(id, existing.status || 'Draft', status || 'Draft', tx);

      return updatedTransfer;
    });

    res.json(result);
  } catch (err: any) {
    console.error('UPDATE TRANSFER ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/items/:id/transactions', async (req, res) => {
  try {
    const { id } = req.params;
    const transactions = await prisma.stockLedger.findMany({
      where: { itemId: id },
      include: { location: true },
      orderBy: { createdAt: 'desc' }
    });
    
    const enriched = await Promise.all(transactions.map(async (t: any) => {
      let reference = t.transactionType === 'Opening Balance' ? 'Opening Balance' : null;
      if (t.sourceDocumentId) {
        if (t.transactionType === 'Purchase Invoice') {
          const doc = await prisma.invoices.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'Sales Invoice') {
          const doc = await prisma.invoice.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'Credit Note') {
          const doc = await prisma.creditNote.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'Debit Note') {
          const doc = await prisma.debitNote.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'Delivery Note') {
          const doc = await prisma.deliveryNote.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'GRN' || t.transactionType === 'Goods Received') {
          const doc = await prisma.goodsReceivedNote.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'Transfer Out' || t.transactionType === 'Transfer In') {
          const doc = await prisma.inventoryTransfer.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        } else if (t.transactionType === 'Write-Off') {
          const doc = await prisma.inventoryWriteOff.findUnique({ where: { id: t.sourceDocumentId } });
          reference = doc?.reference;
        }
      }
      return { ...t, reference };
    }));
    
    res.json(enriched);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory-write-offs', async (req, res) => {
  try {
    const writeOffs = await prisma.inventoryWriteOff.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(writeOffs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory-write-offs/:id', async (req, res) => {
  try {
    const wo = await prisma.inventoryWriteOff.findUnique({
      where: { id: req.params.id }
    });
    if (!wo) return res.status(404).json({ error: 'Write-off not found' });
    res.json(wo);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory-write-offs', async (req, res) => {
  const { reference, date, inventoryItem, qty, account, allocation, taxCode, division, description, amount, status } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const wo = await tx.inventoryWriteOff.create({
        data: {
          reference,
          date: parseDate(date),
          inventoryItem,
          qty: Number(qty),
          account,
          allocation,
          taxCode,
          division,
          description,
          amount: amount ? Number(amount) : undefined,
          status: status || 'Draft'
        }
      });

      if (wo.status === 'Approved') {
        const item = await tx.item.findFirst({
          where: {
            OR: [
              { id: inventoryItem.length === 36 ? inventoryItem : undefined },
              { itemCode: inventoryItem },
              { itemName: inventoryItem }
            ]
          }
        });
        if (item) {
          await adjustItemInventory(item.id, -Number(qty), 'Write-Off', wo.id, 'Main Warehouse', tx);
        }
      }

      await postInventoryWriteOff(tx, wo);
      return wo;
    });

    res.json(result);
  } catch (err: any) {
    console.error('CREATE WRITE OFF ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/inventory-write-offs/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    const existing = await prisma.inventoryWriteOff.findUnique({
      where: { id }
    });

    if (!existing) {
      return res.status(404).json({ error: 'Write-off not found' });
    }

    const result = await prisma.$transaction(async (tx) => {
      // 1. Revert old stock deduction if status was 'Approved'
      if (existing.status === 'Approved' && status !== 'Approved') {
        const item = await tx.item.findFirst({
          where: {
            OR: [
              { id: existing.inventoryItem.length === 36 ? existing.inventoryItem : undefined },
              { itemCode: existing.inventoryItem },
              { itemName: existing.inventoryItem },
              { itemCode: existing.inventoryItem.split(' - ')[0] }
            ]
          }
        });
        if (item) {
          await tx.item.update({
            where: { id: item.id },
            data: { qtyOnHand: { increment: Number(existing.qty) }, qtyOwned: { increment: Number(existing.qty) } }
          });
        }
        await tx.stockLedger.deleteMany({
          where: {
            sourceDocumentId: id,
            transactionType: 'Write-Off'
          }
        });
      }

      // 2. Perform the update
      const updatedWo = await tx.inventoryWriteOff.update({
        where: { id },
        data: { status: status || 'Draft' }
      });

      // 3. Apply new stock deduction if status is 'Approved'
      if (status === 'Approved' && existing.status !== 'Approved') {
        const item = await tx.item.findFirst({
          where: {
            OR: [
              { id: updatedWo.inventoryItem.length === 36 ? updatedWo.inventoryItem : undefined },
              { itemCode: updatedWo.inventoryItem },
              { itemName: updatedWo.inventoryItem },
              { itemCode: updatedWo.inventoryItem.split(' - ')[0] }
            ]
          }
        });
        if (item) {
          await adjustItemInventory(item.id, -Number(updatedWo.qty), 'Write-Off', updatedWo.id, 'Main Warehouse', tx);
        }
      }

      await postInventoryWriteOff(tx, updatedWo);
      return updatedWo;
    });

    res.json(result);
  } catch (err: any) {
    console.error('PATCH WRITE OFF ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/inventory-write-offs/:id', async (req, res) => {
  const { id } = req.params;
  const { reference, date, inventoryItem, qty, account, allocation, taxCode, division, description, amount, status } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.inventoryWriteOff.findUnique({
        where: { id }
      });

      if (!existing) {
        throw new Error('Write-off not found');
      }

      if (existing.status === 'Approved') {
        const oldItem = await tx.item.findFirst({
          where: {
            OR: [
              { id: existing.inventoryItem.length === 36 ? existing.inventoryItem : undefined },
              { itemCode: existing.inventoryItem },
              { itemName: existing.inventoryItem }
            ]
          }
        });
        if (oldItem) {
          await tx.item.update({
            where: { id: oldItem.id },
            data: { qtyOnHand: { increment: Number(existing.qty) }, qtyOwned: { increment: Number(existing.qty) } }
          });
        }
        await tx.stockLedger.deleteMany({ where: { sourceDocumentId: id } });
      }

      const updatedWo = await tx.inventoryWriteOff.update({
        where: { id },
        data: {
          reference,
          date: parseDate(date),
          inventoryItem,
          qty: Number(qty),
          account,
          allocation,
          taxCode,
          division,
          description,
          amount: amount ? Number(amount) : undefined,
          status: status || 'Draft'
        }
      });

      if (updatedWo.status === 'Approved') {
        const newItem = await tx.item.findFirst({
          where: {
            OR: [
              { id: inventoryItem.length === 36 ? inventoryItem : undefined },
              { itemCode: inventoryItem },
              { itemName: inventoryItem }
            ]
          }
        });
        if (newItem) {
          await adjustItemInventory(newItem.id, -Number(qty), 'Write-Off', updatedWo.id, 'Main Warehouse', tx);
        }
      }

      await postInventoryWriteOff(tx, updatedWo);
      return updatedWo;
    });

    res.json(result);
  } catch (err: any) {
    console.error('UPDATE WRITE OFF ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/debit-notes', async (req, res) => {
  try {
    const notes = await prisma.debitNote.findMany({
      include: {
        supplier: true,
        customer: true,
        items: {
          include: { item: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(notes);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/debit-notes/:id', async (req, res) => {
  try {
    const note = await prisma.debitNote.findUnique({
      where: { id: req.params.id },
      include: {
        supplier: true,
        customer: true,
        items: {
          include: { item: true }
        }
      }
    });
    if (!note) return res.status(404).json({ error: 'Not found' });
    res.json(note);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

const saveDebitNote = async (req: any, res: any) => {
  try {
    const body = req.body;
    await checkLockDate(prisma, body.issueDate);
    const saved = await prisma.$transaction(async (tx) => {
      const existing = req.params.id ? await tx.debitNote.findUnique({ where: { id: req.params.id } }) : null;
      if (req.params.id && !existing) throw new Error('Debit note not found');
      if (existing) {
        const oldStock = await tx.stockLedger.findMany({ where: { sourceDocumentId: existing.id } });
        for (const row of oldStock) {
          await tx.item.update({ where: { id: row.itemId }, data: {
            qtyOnHand: { decrement: Number(row.qtyChange) }, qtyOwned: { decrement: Number(row.qtyChange) }
          } });
        }
        await tx.stockLedger.deleteMany({ where: { sourceDocumentId: existing.id } });
        await reverseJournal(tx, existing.id);
      }
      const code = currencyCode(body.currency);
      const rate = code === 'ZMW' ? 1 : Number(body.exchangeRate || body.docOptions?.exchangeRate) || await resolveRateAtDate(tx, body.issueDate, code);
      const opts = body.docOptions || {};
      const invoiceId = opts.purchaseInvoiceId;
      if (invoiceId && invoiceId !== 'Automatic') {
        const invoice = await tx.invoices.findUnique({ where: { id: invoiceId } });
        if (!invoice || invoice.supplier_id !== body.supplierId || currencyCode(invoice.currency) !== code) {
          throw new Error('Select a purchase invoice for this supplier and currency');
        }
      }
      const data: any = {
        reference: body.reference || existing?.reference || await generateNextReference('debit-note', tx),
        issueDate: parseDate(body.issueDate) || new Date(), supplierId: body.supplierId || null,
        customerId: body.customerId || null, amount: Number(body.amount) || 0,
        description: body.description || '', currency: code, exchangeRate: rate,
        status: body.status || 'Posted', docOptions: opts,
        items: { ...(existing ? { deleteMany: {} } : {}), create: (body.items || []).map((item: any) => ({
          itemId: item.itemId || null, description: item.description || '',
          account: item.account || 'Inventory on hand', qty: Number(item.qty) || 0,
          unitPrice: Number(item.unitPrice) || 0, totalAmount: Number(item.totalAmount) || 0,
          taxCode: item.taxCode || 'No tax', discount: Number(item.discount) || 0,
        })) },
      };
      const note = existing
        ? await tx.debitNote.update({ where: { id: existing.id }, data, include: { items: true } })
        : await tx.debitNote.create({ data, include: { items: true } });
      if (!['Draft', 'Cancelled', 'Void'].includes(note.status)) {
        await postDebitNote(tx, note);
        for (const item of note.items) {
          if (item.itemId && /inventory/i.test(item.account || '')) {
            await adjustItemInventory(item.itemId, -Number(item.qty), 'Debit Note', note.id, opts.deliveryLocation, tx);
          }
        }
      }
      return note;
    });
    res.json(saved);
  } catch (err: any) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
};
app.post('/api/debit-notes', saveDebitNote);
app.put('/api/debit-notes/:id', saveDebitNote);
app.get('/api/credit-notes', async (req, res) => {
  try {
    const creditNotes = await prisma.creditNote.findMany({
      include: {
        customer: true,
        items: { include: { item: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(creditNotes.map(n => ({
      ...n,
      customer: n.customer?.name || 'Unknown',
      amount: n.grandTotal,
      issueDate: formatDate(n.issueDate),
      timestamp: formatDateTime(n.createdAt)
    })));
  } catch (err) {
    console.error('Error fetching credit notes:', err);
    res.status(500).json({ error: 'Failed to fetch credit notes' });
  }
});

app.post('/api/credit-notes', async (req, res) => {
  try {
    const { reference, customerId, issueDate, currency, items, options, description, grandTotal, balance, status, salesInvoiceId, salesInvoiceRef } = req.body;
    
    // Auto-generate reference if not provided
    let finalRef = reference;
    if (!finalRef) {
      finalRef = await generateNextReference('credit-note');
    }
    const finalAmount = Number(grandTotal ?? req.body.amount) || 0;

    const newNote = await prisma.$transaction(async (tx) => {
    const saved = await tx.creditNote.create({
      data: {
        reference: finalRef,
        issueDate: issueDate ? new Date(issueDate) : new Date(),
        customerId,
        salesInvoiceId: salesInvoiceId || null,
        description,
        currency: currency || 'ZMW',
        exchangeRate: Number(req.body.exchangeRate) || 1,
        grandTotal: finalAmount,
        balance: Number(balance ?? finalAmount) || 0,
        status: status || 'Open',
        docOptions: { ...(options || {}), salesInvoiceId: salesInvoiceId || null, salesInvoiceRef: salesInvoiceRef || null },
        items: {
          create: (items || []).map((i: any) => ({
            itemId: i.itemId || null,
            description: i.description || i.item || '',
            qty: Number(i.qty) || 1,
            unitPrice: Number(i.unitPrice) || 0,
            taxCode: i.taxCode || 'VAT 16%',
            discount: Number(i.discount) || 0,
            totalAmount: Number(i.totalAmount) || (Number(i.qty || 1) * Number(i.unitPrice || 0))
          }))
        }
      },
      include: { items: true, customer: true }
    });
    await postCreditNote(tx, saved);
    return saved;
    });
    res.json(newNote);
  } catch (err) {
    console.error('Error creating credit note:', err);
    res.status(500).json({ error: 'Failed to create credit note' });
  }
});

app.put('/api/credit-notes/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { reference, issueDate, description, currency, items, options, grandTotal, balance, status, salesInvoiceId } = req.body;

    const updatedNote = await prisma.$transaction(async (tx) => {
    const previous = await tx.creditNote.findUnique({ where: { id } });
    const saved = await tx.creditNote.update({
      where: { id },
      data: {
        reference,
        issueDate: issueDate ? new Date(issueDate) : undefined,
        salesInvoiceId: salesInvoiceId || null,
        description,
        currency,
        exchangeRate: Number(req.body.exchangeRate) || 1,
        grandTotal: Number(grandTotal) || 0,
        balance: Number(balance) || 0,
        status,
        docOptions: { ...(options || {}), salesInvoiceId: salesInvoiceId || null },
        items: {
          deleteMany: {},
          create: items.map((i: any) => ({
            itemId: i.itemId || null,
            description: i.description || i.item || '',
            qty: Number(i.qty) || 1,
            unitPrice: Number(i.unitPrice) || 0,
            taxCode: i.taxCode || 'VAT 16%',
            discount: Number(i.discount) || 0,
            totalAmount: Number(i.totalAmount) || (Number(i.qty || 1) * Number(i.unitPrice || 0))
          }))
        }
      },
      include: { items: true, customer: true }
    });
    await postCreditNote(tx, saved);
    if (previous?.salesInvoiceId && previous.salesInvoiceId !== saved.salesInvoiceId) await refreshSalesInvoiceBalance(tx, previous.salesInvoiceId);
    return saved;
    });
    res.json(updatedNote);
  } catch (err) {
    console.error('Error updating credit note:', err);
    res.status(500).json({ error: 'Failed to update credit note' });
  }
});

// --- PROCUREMENT ---
app.get('/api/purchase-enquiries', async (req, res) => {
  try {
    const enquiries = await prisma.purchaseEnquiry.findMany({
      include: {
        supplier: true,
        items: {
          include: { item: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    console.log(`[ENQUIRY GET] Fetched ${enquiries.length} enquiries`);
    res.json(enquiries);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/purchase-enquiries/:id', async (req, res) => {
  try {
    const enquiry = await prisma.purchaseEnquiry.findUnique({
      where: { id: req.params.id },
      include: {
        supplier: true,
        items: {
          include: { item: true }
        }
      }
    });
    if (!enquiry) return res.status(404).json({ error: 'Purchase enquiry not found' });
    res.json(enquiry);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});
app.post('/api/purchase-enquiries', async (req, res) => {
  const { supplierId, reference, items, amount, currency, description, issueDate, status, docOptions } = req.body;
  try {
    const result = await prisma.purchaseEnquiry.create({
      data: {
        supplierId,
        reference,
        amount: Number(amount),
        currency,
        description,
        issueDate: issueDate ? parseDate(issueDate) : undefined,
        status: status || 'Active',
        docOptions: docOptions || {},
        items: {
          create: items.map((item: any) => ({
            itemId: item.itemId || null,
            description: item.description,
            qty: Number(item.qty),
            unitPrice: Number(item.unitPrice),
            taxCode: item.taxCode || 'VAT 16%',
            unit: item.unit || '',
            totalAmount: Number(item.totalAmount),
            discount: item.discount || '',
            division: item.division || 'General'
          }))
        }
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('[PURCHASE ENQUIRY CREATE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/purchase-enquiries/:id', async (req, res) => {
  const { id } = req.params;
  const { supplierId, reference, items, amount, currency, description, issueDate, status, docOptions } = req.body;
  try {
    await prisma.purchaseEnquiryItem.deleteMany({ where: { purchaseEnquiryId: id } });
    const result = await prisma.purchaseEnquiry.update({
      where: { id },
      data: {
        supplierId,
        reference,
        amount: Number(amount),
        currency,
        description,
        issueDate: issueDate ? parseDate(issueDate) : undefined,
        status: status || 'Active',
        docOptions: docOptions || {},
        items: {
          create: items.map((item: any) => ({
            itemId: item.itemId || null,
            description: item.description,
            qty: Number(item.qty),
            unitPrice: Number(item.unitPrice),
            taxCode: item.taxCode || 'VAT 16%',
            unit: item.unit || '',
            totalAmount: Number(item.totalAmount),
            discount: item.discount || '',
            division: item.division || 'General'
          }))
        }
      }
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/purchase-enquiries/:id', async (req, res) => {
  const { id } = req.params;
  const { status, itemIds } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Fetch current items to calculate total amount
      const currentEnquiry = await tx.purchaseEnquiry.findUnique({
        where: { id },
        include: { items: true }
      });
      
      console.log(`[DEBUG PATCH ENQUIRY] items for id ${id}:`, currentEnquiry?.items);
      
      const calculatedAmount = currentEnquiry?.items.reduce((sum, item) => {
        const itemTotal = Number(item.totalAmount || 0);
        if (itemTotal > 0) return sum + itemTotal;
        return sum + (Number(item.qty || 0) * Number(item.unitPrice || 0));
      }, 0) || 0;

      console.log(`[DEBUG PATCH ENQUIRY] calculatedAmount: ${calculatedAmount}`);

      // 2. Update Enquiry Status and Amount
      const enquiry = await tx.purchaseEnquiry.update({
        where: { id },
        data: { status, amount: calculatedAmount },
        include: { items: true }
      });

      // 3. If Accepted or Partially Accepted, create or update a PO
      if (status === 'Accepted' || status === 'Partially Accepted') {
        console.log(`>>> [ENQUIRY APPROVE] Converting Enquiry ${id} (${enquiry.reference}) to PO`);
        
        let itemsToConvert = enquiry.items;
        if (itemIds && Array.isArray(itemIds) && itemIds.length > 0) {
          itemsToConvert = enquiry.items.filter(item => itemIds.includes(item.itemId!));
        }

        // Check if PO already exists by Link or by Reference to prevent collisions
        const existingPO = await tx.purchaseOrder.findFirst({
          where: {
            OR: [
              { sourceEnquiryId: id },
              { reference: enquiry.reference }
            ]
          }
        });

        if (existingPO) {
          console.log(`[ENQUIRY APPROVE] PO already exists (${existingPO.reference}). Updating/Appending...`);
          
          for (const item of itemsToConvert) {
            const existingItem = await tx.purchaseOrderItem.findFirst({
              where: { purchaseOrderId: existingPO.id, itemId: item.itemId }
            });
            if (!existingItem) {
              await tx.purchaseOrderItem.create({
                data: {
                  purchaseOrderId: existingPO.id,
                  itemId: item.itemId,
                  description: item.description,
                  qty: item.qty,
                  unitPrice: item.unitPrice,
                  totalAmount: Number(item.totalAmount) > 0 ? item.totalAmount : (Number(item.qty || 0) * Number(item.unitPrice || 0)),
                  division: item.division,
                  taxCode: item.taxCode,
                  discount: item.discount
                }
              });
            }
          }

          // Recalculate PO total amount
          const updatedPOItems = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: existingPO.id } });
          const newTotal = updatedPOItems.reduce((sum, item) => sum + Number(item.totalAmount || 0), 0);

          await tx.purchaseOrder.update({
            where: { id: existingPO.id },
            data: {
              sourceEnquiryId: id, // Ensure it's linked
              amount: newTotal
            }
          });
        } else {
          // Create new PO with original reference format
          const poReference = enquiry.reference || `PO-${Date.now()}`;
          console.log(`[ENQUIRY APPROVE] Creating new PO: ${poReference}`);
          
          const newTotal = itemsToConvert.reduce((sum, item) => {
            const itemTotal = Number(item.totalAmount || 0);
            if (itemTotal > 0) return sum + itemTotal;
            return sum + (Number(item.qty || 0) * Number(item.unitPrice || 0));
          }, 0);

          await tx.purchaseOrder.create({
            data: {
              reference: poReference,
              orderDate: new Date(),
              supplierId: enquiry.supplierId,
              description: `Generated from Enquiry ${enquiry.reference}. ${enquiry.description || ''}`,
              currency: enquiry.currency,
              amount: newTotal,
              status: 'Open',
              sourceEnquiryId: id,
              docOptions: enquiry.docOptions || {},
              items: {
                create: itemsToConvert.map(item => ({
                  itemId: item.itemId,
                  description: item.description,
                  qty: item.qty,
                  unitPrice: item.unitPrice,
                  totalAmount: Number(item.totalAmount) > 0 ? item.totalAmount : (Number(item.qty || 0) * Number(item.unitPrice || 0)),
                  division: item.division,
                  taxCode: item.taxCode,
                  discount: item.discount
                }))
              }
            }
          });
        }
        console.log(`[ENQUIRY APPROVE] Done.`);
      }
      return enquiry;
    });

    res.json(result);
  } catch (err: any) {
    console.error('PATCH PURCHASE ENQUIRY ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/purchase-enquiries/:id/quotes', async (req, res) => {
  const { id } = req.params;
  const { items } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      for (const item of items) {
        if (item.id) {
          await tx.purchaseEnquiryItem.update({
            where: { id: item.id },
            data: { 
              unitPrice: item.unitPrice,
              totalAmount: item.totalAmount
            }
          });
        }
      }
      return tx.purchaseEnquiry.findUnique({
        where: { id },
        include: { items: { include: { item: true } }, supplier: true }
      });
    });
    res.json(result);
  } catch (err: any) {
    console.error('PATCH PURCHASE ENQUIRY QUOTES ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/purchase-orders', async (req, res) => {
  try {
    const orders = await prisma.purchaseOrder.findMany({
      include: {
        supplier: true,
        goodsReceivedNotes: { include: { items: true } },
        items: {
          include: { item: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    const purchaseInvoices = await prisma.invoices.findMany({ include: { items: true } });
    const ordersWithQty = orders.map(o => {
      const qtyOnDeliver = o.items.reduce((sum, item) => sum + Number(item.qty || 0), 0);
      const qtyReceived = o.goodsReceivedNotes.filter(g => ['Approved', 'Received'].includes(g.status))
        .reduce((sum, g) => sum + g.items.reduce((s, i) => s + Number(i.qty || 0), 0), 0);
      const invoiced = purchaseInvoices.filter(i => !['Draft', 'Cancelled', 'Void'].includes(i.status) &&
        ((i.docOptions as any)?.purchaseOrderId === o.id || i.reference === o.reference));
      const qtyInvoiced = invoiced.reduce((sum, i) => sum + i.items.reduce((v, line) => v + Number(line.qty || 0), 0), 0);
      return { ...o, qtyOnDeliver, qtyReceived, qtyBalance: Math.max(0, qtyOnDeliver - qtyReceived),
        qtyToReceive: Math.max(0, qtyOnDeliver - qtyReceived), qtyToInvoice: Math.max(0, qtyOnDeliver - qtyInvoiced) };
    });
    console.log(`[PO GET] Fetched ${orders.length} orders:`, ordersWithQty.map(o => ({ ref: o.reference, status: o.status, qty: o.qtyOnDeliver })));
    res.json(ordersWithQty);
  } catch (err: any) {
    console.error('GET PURCHASE ORDERS ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/purchase-orders/:id', async (req, res) => {
  try {
    const order = await prisma.purchaseOrder.findUnique({
      where: { id: req.params.id },
      include: {
        supplier: true,
        items: {
          include: { item: true }
        }
      }
    });
    if (!order) return res.status(404).json({ error: 'Purchase order not found' });
    res.json(order);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/purchase-orders/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  try {
    if (status === 'Invoiced') {
      // Use a transaction: create invoice from PO data, then mark PO as Invoiced
      const result = await prisma.$transaction(async (tx) => {
        // 1. Fetch the full PO with items - use broad include
        const order = await tx.purchaseOrder.findUnique({
          where: { id },
          include: {
            items: {
              include: { item: true }
            },
            supplier: true
          }
        });
        if (!order) throw new Error('Purchase order not found');

        const priorInvoice = await tx.invoices.findFirst({ where: { docOptions: { path: ['purchaseOrderId'], equals: id } } });
        if (priorInvoice) return tx.purchaseOrder.update({ where: { id }, data: { status: 'Invoiced' } });
        const sourceItems = order.items || [];
        console.log(`[PO->PI] Found ${sourceItems.length} source items for PO ${order.reference}`);

        // 2. Create Purchase Invoice
        const baseDate = order.orderDate || new Date();
        const dueDate = new Date(baseDate);
        dueDate.setDate(dueDate.getDate() + 30);

        const newInvoice = await tx.invoices.create({
          data: {
            reference: await generateNextReference('purchase-invoice', tx),
            currency: order.currency,
            exchangeRate: order.exchangeRate,
            supplier_id: order.supplierId,
            grand_total: order.amount || 0,
            status: 'Unpaid',
            due_date: dueDate,
            description: order.description || `Generated from ${order.reference}`,
            docOptions: { ...((order.docOptions as any) || {}), purchaseOrderId: order.id, exchangeRate: Number(order.exchangeRate || 1), currency: order.currency },
            items: {
              create: sourceItems.map((it: any) => ({
                itemId: it.itemId || it.item_id || it.item?.id,
                description: it.description || it.item?.itemName || it.itemName || it.item_name || 'No Description',
                qty: Number(it.qty || it.quantity) || 1,
                unitPrice: Number(it.unitPrice || it.unit_price || it.price) || 0,
                totalAmount: Number(it.totalAmount) || (Number(it.qty || it.quantity || 1) * Number(it.unitPrice || it.unit_price || 0)) || 0,
                taxCode: it.taxCode || it.tax_code || 'No tax',
                discount: it.discount || '',
                division: it.division || 'General',
                account: it.account || 'Inventory'
              }))
            }
          },
          include: { items: true }
        });
        console.log(`[PO->PI] Success. Created Invoice ID: ${newInvoice.id} with ${newInvoice.items?.length} items.`);

        await postPurchaseInvoice(tx, newInvoice);

        // 3. Mark PO as Invoiced (hides from PO list)
        const updated = await tx.purchaseOrder.update({
          where: { id },
          data: { status: 'Invoiced' }
        });

        return updated;
      });
      return res.json(result);
    }

    // For all other status changes (Rejected, etc.)
    const result = await prisma.purchaseOrder.update({
      where: { id },
      data: { status }
    });
    res.json(result);
  } catch (err: any) {
    console.error('PATCH PURCHASE ORDER ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- PURCHASE INVOICES ---
app.get('/api/purchase-invoices', async (req, res) => {
  try {
    const debitCredits = await purchaseDebitCredits(prisma);
    const invs = await prisma.invoices.findMany({
      include: {
        suppliers: true,
        items: {
          include: { item: true }
        }
      },
      orderBy: { created_at: 'desc' }
    });
    const allocs: any[] = await listPaymentAllocations(prisma);
    const paidMap: Record<string, number> = {};
    for (const a of allocs) {
      paidMap[a.invoiceId] = Number(a.amount || 0);
    }
    const costingRows = await prisma.procurementCosting.findMany({
      where: { purchaseInvoiceId: { not: null } },
      select: { purchaseInvoiceId: true },
    }).catch(() => []);
    const costedIds = new Set((costingRows || []).map((row: any) => row.purchaseInvoiceId).filter(Boolean));
    const mapped = invs.map(inv => {
      const itemsTotal = (inv.items || []).reduce((sum, item) => {
        const itemTotal = Number(item.totalAmount) || 0;
        return sum + itemTotal;
      }, 0);
      const totalDiscount = (inv.items || []).reduce((sum, item) => {
        if (!(inv.docOptions as any)?.columnDiscount) return sum;
        const lineExTax = (Number(item.qty) * Number(item.unitPrice)) || 0;
        const discountVal = parseFloat(item.discount as string) || 0;
        const isExact = (inv.docOptions as any)?.columnDiscountType === 'Exact';
        const discountAmount = isExact ? discountVal : (lineExTax * (discountVal / 100));
        return sum + discountAmount;
      }, 0);
      const grand = Number(inv.grand_total) > 0 ? Number(inv.grand_total) : itemsTotal;
      const paid = paidMap[inv.id] || 0;
      return {
        ...inv,
        description: inv.description || '',
        dueDate: inv.due_date ? formatDate(inv.due_date) : null,
        timestamp: inv.created_at ? formatDateTime(inv.created_at) : null,
        invoiceAmount: grand,
        balanceDue: Math.max(0, Math.round((grand - paid - (debitCredits[inv.id] || 0)) * 100) / 100),
        supplier: inv.suppliers?.name || 'Unknown',
        supplierId: inv.supplier_id,
        currency: inv.currency || (inv.docOptions as any)?.currency || (inv.suppliers as any)?.currency?.split(' - ')[0] || 'ZMW',
        exchangeRate: Number((inv as any).exchangeRate || (inv.docOptions as any)?.exchangeRate || 1),
        discount: totalDiscount,
        hasLandedCost: costedIds.has(inv.id)
      };
    });
    res.json(mapped);
  } catch (err: any) {
    console.error('Fetch purchase invoices error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/purchase-invoices/:id', async (req, res) => {
  const { id } = req.params;
  console.log(`[PI GET /:id] Fetching purchase invoice: ${id}`);
  try {
    const inv = await prisma.invoices.findUnique({
      where: { id },
      include: {
        suppliers: true,
        items: {
          include: { item: true }
        }
      }
    });
    if (!inv) return res.status(404).json({ error: 'Purchase invoice not found' });

    console.log(`[PI GET /:id] Raw inv keys: ${Object.keys(inv)}`);
    console.log(`[PI GET /:id] description: ${inv.description}`);
    console.log(`[PI GET /:id] items count: ${inv.items?.length}`);

    const totalDiscount = (inv.items || []).reduce((sum, item) => {
      if (!(inv.docOptions as any)?.columnDiscount) return sum;
      const lineExTax = (Number(item.qty) * Number(item.unitPrice)) || 0;
      const discountVal = parseFloat(item.discount as string) || 0;
      const isExact = (inv.docOptions as any)?.columnDiscountType === 'Exact';
      return sum + (isExact ? discountVal : (lineExTax * (discountVal / 100)));
    }, 0);
    const itemsTotal = (inv.items || []).reduce((sum, item) => sum + (Number(item.totalAmount) || 0), 0);
    const mapped = {
      ...inv,
      description: inv.description || '',
      discount: totalDiscount,
      items: (inv.items || []).map((i: any) => ({
        ...i,
        itemName: i.item?.itemName || '',
        qty: Number(i.qty),
        unitPrice: Number(i.unitPrice),
        totalAmount: Number(i.totalAmount)
      })),
      dueDate: inv.due_date ? formatDate(inv.due_date) : null,
      issueDate: inv.created_at ? inv.created_at.toISOString().split('T')[0] : null,
      grandTotal: inv.grand_total || itemsTotal,
      invoiceAmount: inv.grand_total || itemsTotal,
      currency: inv.currency || (inv.docOptions as any)?.currency || (inv.suppliers as any)?.currency?.split(' - ')[0] || 'ZMW',
      exchangeRate: Number((inv as any).exchangeRate || (inv.docOptions as any)?.exchangeRate || 1),
      supplier: inv.suppliers?.name || 'Unknown',
      supplierId: inv.supplier_id
    };
    res.json(mapped);
  } catch (err: any) {
    console.error('[PI GET /:id] ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/purchase-invoices', async (req, res) => {
  const { supplierId, reference, grandTotal, dueDate, issueDate, status, description, items, docOptions, currency, exchangeRate } = req.body;
  console.log(`[PI POST] Body items:`, items?.length);
  try {
    await validateCustomFields(prisma, 'purchase-invoice', docOptions);
    await checkLockDate(prisma, issueDate);
    const code = currencyCode(currency || (docOptions as any)?.currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || Number((docOptions as any)?.exchangeRate) || await resolveRateAtDate(prisma, issueDate, code));
    const result = await prisma.$transaction(async (tx) => {
    const saved = await tx.invoices.create({
      data: {
        supplier_id: supplierId,
        reference: reference || await generateNextReference('purchase-invoice', tx),
        grand_total: Number(grandTotal) || 0,
        status: status || 'Unpaid',
        due_date: dueDate ? parseDate(dueDate) : undefined,
        created_at: issueDate ? parseDate(issueDate) : undefined,
        description: description || '',
        currency: code,
        exchangeRate: rate,
        docOptions: { ...(docOptions || {}), currency: code, exchangeRate: rate },
        items: {
          create: (items || []).map((i: any) => ({
            itemId: i.itemId,
            description: i.description || '',
            qty: Number(i.qty) || 0,
            unitPrice: Number(i.unitPrice) || 0,
            totalAmount: Number(i.totalAmount) || 0,
            taxCode: i.taxCode || 'No tax',
            discount: i.discount || '',
            division: i.division || 'General',
            account: i.account || 'Inventory'
          }))
        }
      },
      include: { items: true }
    });
    await postPurchaseInvoice(tx, saved);
    await refreshPurchaseOrderStatus(tx, (saved.docOptions as any)?.purchaseOrderId);
    return saved;
    });

    // Populate procurement price history automatically for each item in the purchase invoice
    if (result.items && result.items.length > 0) {
      try {
        const pDate = result.created_at || new Date();
        const supplier = await prisma.suppliers.findUnique({
          where: { id: supplierId }
        });
        const currency = supplier?.currency || 'USD';

        await Promise.all(
          result.items.map((i: any) => {
            if (i.itemId) {
              return prisma.procurementPriceHistory.create({
                data: {
                  itemId: i.itemId,
                  supplierId,
                  purchaseDate: pDate,
                  qty: i.qty,
                  unitCost: i.unitPrice,
                  currency
                }
              });
            }
            return Promise.resolve();
          })
        );
        console.log(`[PI POST] Successfully populated procurement price history for ${result.items.length} items`);
      } catch (historyErr) {
        console.error('Failed to populate procurement price history on PI creation:', historyErr);
      }
    }

    res.json(result);
  } catch (err: any) {
    console.error('[PURCHASE INVOICE CREATE ERROR]:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put('/api/purchase-invoices/:id', async (req, res) => {
  const { id } = req.params;
  const { supplierId, reference, grandTotal, dueDate, issueDate, status, description, items, docOptions, currency, exchangeRate } = req.body;
  console.log(`>>> [PURCHASE INVOICE PUT] UPDATING ID: ${id}`, JSON.stringify(req.body, null, 2));
  try {
    await validateCustomFields(prisma, 'purchase-invoice', docOptions);
    await checkLockDate(prisma, issueDate);
    const code = currencyCode(currency || (docOptions as any)?.currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || Number((docOptions as any)?.exchangeRate) || await resolveRateAtDate(prisma, issueDate, code));
    const result = await prisma.$transaction(async (tx) => {
    const saved = await tx.invoices.update({
      where: { id },
      data: {
        supplier_id: supplierId,
        reference: reference,
        grand_total: Number(grandTotal) || 0,
        status: status || 'Unpaid',
        due_date: dueDate ? parseDate(dueDate) : undefined,
        created_at: issueDate ? parseDate(issueDate) : undefined,
        description: description || '',
        currency: code,
        exchangeRate: rate,
        docOptions: { ...(docOptions || {}), currency: code, exchangeRate: rate },
        items: {
          deleteMany: {},
          create: (items || []).map((i: any) => ({
            itemId: i.itemId,
            description: i.description || '',
            qty: Number(i.qty) || 0,
            unitPrice: Number(i.unitPrice) || 0,
            totalAmount: Number(i.totalAmount) || 0,
            taxCode: i.taxCode || 'No tax',
            discount: i.discount || '',
            division: i.division || 'General',
            account: i.account || 'Inventory'
          }))
        }
      },
      include: { items: true }
    });
    await postPurchaseInvoice(tx, saved);
    await refreshPurchaseOrderStatus(tx, (saved.docOptions as any)?.purchaseOrderId);
    return saved;
    });
    res.json(result);
  } catch (err: any) {
    console.error('[PURCHASE INVOICE UPDATE ERROR]:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete('/api/purchase-invoices/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const inv = await prisma.invoices.findUnique({ where: { id }, include: { items: true } });
    if (!inv) return res.status(404).json({ error: 'Purchase invoice not found' });
    await syncPurchaseInvoiceStock(prisma, id, [], undefined, true);
    await reverseJournal(prisma, id);
    await prisma.purchaseInvoiceItem.deleteMany({ where: { invoiceId: id } });
    await prisma.invoices.delete({ where: { id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/purchase-orders', async (req, res) => {
  console.log('>>> [PURCHASE ORDER POST] RECEIVED REQUEST');
  console.log('[PO CREATE BODY]:', JSON.stringify(req.body, null, 2));
  const { supplierId, reference, items, amount, currency, description, orderDate, status, docOptions } = req.body;
  try {
    const existing = await prisma.purchaseOrder.findUnique({
      where: { reference }
    });
    if (existing) {
      return res.status(400).json({ error: `A purchase order with reference ${reference} already exists.` });
    }
    const result = await prisma.purchaseOrder.create({
      data: {
        supplierId,
        reference,
        amount: Number(amount) || 0,
        currency: currency || 'ZMW',
        description: description || '',
        orderDate: orderDate ? parseDate(orderDate) : undefined,
        status: status || 'Open',
        docOptions: docOptions || {},
        items: {
          create: (items || []).map((item: any) => ({
            itemId: item.itemId || undefined,
            description: item.description || '',
            qty: Number(item.qty) || 0,
            unitPrice: Number(item.unitPrice) || 0,
            totalAmount: Number(item.totalAmount) || 0,
            taxCode: item.taxCode || 'VAT 16%',
            discount: item.discount || '',
            division: item.division || 'General'
          }))
        }
      }
    });

    // Automatically create a tracking record for the shipment board
    /*
    await prisma.shipment.create({
      data: {
        purchaseOrderId: result.id,
        eta: orderDate ? parseDate(orderDate) : new Date(),
        status: 'Ordered',
        shipmentValue: Number(amount) || 0,
        delayedDays: 0
      }
    });
    */

    res.json(result);
  } catch (err: any) {
    console.error('[PURCHASE ORDER CREATE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/purchase-orders/:id', async (req, res) => {
  const { id } = req.params;
  console.log(`>>> [PURCHASE ORDER PUT] UPDATING ID: ${id}`);
  const { supplierId, reference, items, amount, currency, description, orderDate, status, docOptions } = req.body;
  try {
    const result = await prisma.purchaseOrder.update({
      where: { id },
      data: {
        supplierId,
        reference,
        amount: Number(amount) || 0,
        currency: currency || 'ZMW',
        description: description || '',
        orderDate: orderDate ? parseDate(orderDate) : undefined,
        status: status || 'Open',
        docOptions: docOptions || {},
        items: {
          deleteMany: {}, // Atomically delete all existing items for this PO
          create: (items || []).map((item: any) => ({
            itemId: item.itemId || undefined,
            description: item.description || '',
            qty: Number(item.qty) || 0,
            unitPrice: Number(item.unitPrice) || 0,
            totalAmount: Number(item.totalAmount) || 0,
            taxCode: item.taxCode || 'VAT 16%',
            discount: item.discount || '',
            division: item.division || 'General'
          }))
        }
      }
    });
    res.json(result);
  } catch (err: any) {
    console.error('[PURCHASE ORDER UPDATE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// Routes moved to earlier in the file to ensure registration and proper mapping

// --- GOODS RECEIVED NOTES ---
app.get('/api/goods-received-notes', async (req, res) => {
  try {
    const grns = await prisma.goodsReceivedNote.findMany({
      include: {
        supplier: true,
        purchaseOrder: true,
        items: { include: { item: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    const mappedGrns = grns.map(grn => ({
      ...grn,
      supplier: grn.supplier?.name || 'Unknown',
      purchaseOrder: grn.purchaseOrder?.reference || '—',
      receivedDate: formatDate(grn.receivedDate),
      isPurchaseInvoice: false
    }));

    res.json(mappedGrns);
  } catch (err: any) {
    console.error('Fetch GRNs error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/goods-received-notes/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const grn = await prisma.goodsReceivedNote.findUnique({
      where: { id },
      include: {
        supplier: true,
        purchaseOrder: true,
        items: { include: { item: true } }
      }
    });
    if (!grn) return res.status(404).json({ error: 'GRN not found' });
    res.json({
      ...grn,
      supplier: grn.supplier?.name || 'Unknown',
      purchaseOrder: grn.purchaseOrder?.reference || '—',
      receivedDate: formatDate(grn.receivedDate),
      isPurchaseInvoice: false
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/goods-received-notes', async (req, res) => {
  const { supplierId, reference, items, description, inventoryLocation, receivedDate, purchaseOrderId, purchaseInvoiceId, status } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const grn = await tx.goodsReceivedNote.create({
        data: {
          supplierId,
          reference,
          description,
          inventoryLocation,
          receivedDate: receivedDate ? parseDate(receivedDate) : undefined,
          purchaseOrderId: purchaseOrderId || null,
          purchaseInvoiceId: purchaseInvoiceId || null,
          status: status || 'Draft',
          items: {
            create: (items || []).map((item: any) => ({
              itemId: item.itemId,
              description: item.description,
              qty: Number(item.qty)
            }))
          }
        },
        include: { items: true }
      });

      if (grn.status === 'Approved' || grn.status === 'Received') {
        for (const item of grn.items) {
          if (item.itemId) {
            await adjustItemInventory(item.itemId, Number(item.qty), 'GRN', grn.id, inventoryLocation, tx);
          }
        }
      }

      await refreshPurchaseOrderStatus(tx, purchaseOrderId);

      return grn;
    });

    res.json(result);
  } catch (err: any) {
    console.error('CREATE GRN ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});


app.patch('/api/goods-received-notes/:id/approve', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await prisma.$transaction(async (tx) => {
      let grn = await tx.goodsReceivedNote.findUnique({
        where: { id },
        include: { items: true }
      });

      if (!grn) throw new Error('GRN not found');
      if (grn.status === 'Approved' || grn.status === 'Received') return grn;

      const claimed = await tx.goodsReceivedNote.updateMany({
        where: { id, status: grn.status }, data: { status: 'Approved' }
      });
      if (claimed.count !== 1) throw new Error('GRN changed during approval; reload and try again');

      const updatedGrn = await tx.goodsReceivedNote.update({
        where: { id },
        data: { status: 'Approved' },
        include: { items: true }
      });

      for (const item of updatedGrn.items) {
        if (item.itemId) {
          await adjustItemInventory(item.itemId, Number(item.qty), 'GRN', updatedGrn.id, updatedGrn.inventoryLocation || 'Main Warehouse', tx);
        }
      }

      await refreshPurchaseOrderStatus(tx, updatedGrn.purchaseOrderId);

      return updatedGrn;
    });

    res.json(result);
  } catch (err: any) {
    console.error('APPROVE GRN ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/goods-received-notes/:id', async (req, res) => {
  const { id } = req.params;
  console.log(`>>> [GRN PUT] UPDATING ID: ${id}`);
  const { supplierId, reference, items, description, inventoryLocation, receivedDate, purchaseOrderId, purchaseInvoiceId, status } = req.body;
  try {
    const result = await prisma.$transaction(async (tx) => {
      let grn = await tx.goodsReceivedNote.findUnique({
        where: { id },
        include: { items: true }
      });

      if (grn) {
        if (grn.status === 'Approved' || grn.status === 'Received') {
          for (const item of grn.items) {
            if (item.itemId) {
              await tx.item.update({
                where: { id: item.itemId },
                data: { qtyOnHand: { decrement: Number(item.qty) } }
              });
            }
          }
          await tx.stockLedger.deleteMany({ where: { sourceDocumentId: id } });
        }

        const updatedGrn = await tx.goodsReceivedNote.update({
          where: { id },
          data: {
            supplierId,
            reference,
            description,
            inventoryLocation,
            receivedDate: receivedDate ? parseDate(receivedDate) : undefined,
            purchaseOrderId: purchaseOrderId || null,
            purchaseInvoiceId: purchaseInvoiceId || null,
            status: status || 'Draft',
            items: {
              deleteMany: {},
              create: (items || []).map((item: any) => ({
                itemId: item.itemId,
                description: item.description,
                qty: Number(item.qty)
              }))
            }
          },
          include: { items: true }
        });

        if (updatedGrn.status === 'Approved' || updatedGrn.status === 'Received') {
          for (const item of updatedGrn.items) {
            if (item.itemId) {
              await adjustItemInventory(item.itemId, Number(item.qty), 'GRN', updatedGrn.id, inventoryLocation, tx);
            }
          }
        }

        await refreshPurchaseOrderStatus(tx, purchaseOrderId);
        if (grn.purchaseOrderId !== purchaseOrderId) await refreshPurchaseOrderStatus(tx, grn.purchaseOrderId);

        return updatedGrn;
      }
      throw new Error('GRN not found');
    });

    res.json(result);
  } catch (err: any) {
    console.error('[GRN UPDATE ERROR]:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- FOOTERS ---
app.get('/api/footers', async (req, res) => {
  try {
    const footers = await prisma.footer.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(footers);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/footers', async (req, res) => {
  try {
    const result = await prisma.footer.create({ data: req.body });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/footers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, content } = req.body;
    const result = await prisma.footer.update({
      where: { id },
      data: { name, content }
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/footers/:id', async (req, res) => {
  try {
    await prisma.footer.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Email setup
const upload = multer({ storage: multer.memoryStorage() });

app.post('/api/send-email', upload.single('attachment'), async (req, res) => {
  const { to, cc, bcc, subject, body } = req.body;
  const attachment = req.file;

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT) || 587,
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    // Check if credentials are set
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
      console.warn('[EMAIL] Real SMTP credentials not configured in .env. Simulating email send.');
      return res.json({ success: true, simulated: true, message: 'Email sent (Simulated - Configure SMTP in .env)' });
    }

    const mailOptions: any = {
      from: `"OMNIROSOL ERP" <${process.env.SMTP_USER}>`,
      to,
      cc,
      bcc,
      subject,
      text: body,
    };

    if (attachment) {
      mailOptions.attachments = [
        {
          filename: attachment.originalname || 'Document.pdf',
          content: attachment.buffer,
        }
      ];
    }

    const info = await transporter.sendMail(mailOptions);
    console.log('[EMAIL] Message sent: %s', info.messageId);
    
    res.json({ success: true, messageId: info.messageId });
  } catch (err: any) {
    console.error('[EMAIL ERROR]', err);
    res.status(500).json({ error: 'Failed to send email: ' + err.message });
  }
});
// --- PAYMENTS ---
app.get('/api/payments', async (req, res) => {
  try {
    const payments = await prisma.payment.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(payments);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/payments/:id', async (req, res) => {
  try {
    const payment = await prisma.payment.findUnique({
      where: { id: req.params.id }
    });
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    const allocations = await listPaymentAllocations(prisma, payment.id);
    res.json({ ...payment, allocations });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/payments', async (req, res) => {
  try {
    const { reference, date, paidToContact, paidFromAccount, description, amount, currency, exchangeRate, status, items, allocations, division } = req.body;
    await checkLockDate(prisma, date);
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, date, code));
    const newPayment = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          reference: reference || await generateNextReference('payment', tx),
          date: date ? new Date(date) : undefined,
          paidToContact,
          paidFromAccount,
          description,
          amount,
          currency: code,
          exchangeRate: rate,
          status: status || 'Completed',
          division: division || 'General',
          items: items || null
        }
      });
      await postPayment(tx, payment, allocations);
      return payment;
    });
    res.json(newPayment);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put('/api/payments/:id', async (req, res) => {
  try {
    const { reference, date, paidToContact, paidFromAccount, description, amount, currency, exchangeRate, status, items, allocations, division } = req.body;
    await checkLockDate(prisma, date);
    const code = currencyCode(currency);
    const rate = code === 'ZMW' ? 1 : (Number(exchangeRate) || await resolveRateAtDate(prisma, date, code));
    const updatedPayment = await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.update({
        where: { id: req.params.id },
        data: {
          reference,
          date: date ? new Date(date) : undefined,
          paidToContact,
          paidFromAccount,
          description,
          amount,
          currency: code,
          exchangeRate: rate,
          status: status || 'Completed',
          division: division || 'General',
          items: items || null
        }
      });
      await postPayment(tx, payment, allocations);
      return payment;
    });
    res.json(updatedPayment);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete('/api/payments/:id', async (req, res) => {
  try {
    await prisma.$transaction(async (tx) => {
      await reversePaymentAllocations(tx, req.params.id);
      await reverseJournal(tx, req.params.id);
      await tx.payment.delete({
        where: { id: req.params.id }
      });
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inter-account-transfers', async (req, res) => {
  try {
    const transfers = await prisma.interAccountTransfer.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(transfers);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inter-account-transfers/:id', async (req, res) => {
  try {
    const transfer = await prisma.interAccountTransfer.findUnique({
      where: { id: req.params.id }
    });
    if (!transfer) return res.status(404).json({ error: 'Transfer not found' });
    res.json(transfer);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inter-account-transfers', async (req, res) => {
  try {
    const { reference, date, paidFromAccount, receivedInAccount, description, amount, currency, paidAmount, paidCurrency, receivedAmount, receivedCurrency, division } = req.body;
    const finalRef = reference || await generateNextReference('inter-account-transfer');
    const finalPaidAmount = Number(paidAmount ?? amount) || 0;
    const finalReceivedAmount = Number(receivedAmount ?? paidAmount ?? amount) || finalPaidAmount;
    const finalPaidCurrency = paidCurrency || currency || 'ZMW';
    const finalReceivedCurrency = receivedCurrency || currency || 'ZMW';
    
    const result = await prisma.$transaction(async (tx) => {
      const transfer = await tx.interAccountTransfer.create({
        data: {
          reference: finalRef,
          date: new Date(date),
          paidFromAccount,
          receivedInAccount,
          description,
          division: division || 'General',
          amount: finalPaidAmount,
          currency: finalPaidCurrency,
          paidAmount: finalPaidAmount,
          paidCurrency: finalPaidCurrency,
          receivedAmount: finalReceivedAmount,
          receivedCurrency: finalReceivedCurrency,
          status: 'Completed'
        }
      });
      await postTransfer(tx, transfer);
      return transfer;
    });
    res.status(201).json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/inter-account-transfers/:id', async (req, res) => {
  try {
    const { reference, date, paidFromAccount, receivedInAccount, description, amount, currency, paidAmount, paidCurrency, receivedAmount, receivedCurrency, division } = req.body;
    const finalPaidAmount = Number(paidAmount ?? amount) || 0;
    const finalReceivedAmount = Number(receivedAmount ?? paidAmount ?? amount) || finalPaidAmount;
    const finalPaidCurrency = paidCurrency || currency || 'ZMW';
    const finalReceivedCurrency = receivedCurrency || currency || 'ZMW';

    const result = await prisma.$transaction(async (tx) => {
      const transfer = await tx.interAccountTransfer.update({
        where: { id: req.params.id },
        data: {
          reference,
          date: date ? new Date(date) : undefined,
          paidFromAccount,
          receivedInAccount,
          description,
          division: division || 'General',
          amount: finalPaidAmount,
          currency: finalPaidCurrency,
          paidAmount: finalPaidAmount,
          paidCurrency: finalPaidCurrency,
          receivedAmount: finalReceivedAmount,
          receivedCurrency: finalReceivedCurrency,
        }
      });
      await postTransfer(tx, transfer);
      return transfer;
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/inter-account-transfers/:id', async (req, res) => {
  try {
    const transfer = await prisma.interAccountTransfer.findUnique({ where: { id: req.params.id }});
    if (transfer) {
      await prisma.$transaction(async (tx) => {
        // Delete associated ledger entries
        await tx.ledgerEntry.deleteMany({
          where: { source_document_id: transfer.id }
        });
        await tx.interAccountTransfer.delete({ where: { id: transfer.id }});
      });
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

async function validateJournalParties(db: any, lines: any[]) {
  if (lines.length < 2) throw Object.assign(new Error('A journal requires at least two lines'), { statusCode: 400 });
  for (const line of lines) {
    const account = await db.chartOfAccount.findUnique({ where: { id: line.accountId } });
    if (!account) throw Object.assign(new Error('Journal account not found'), { statusCode: 400 });
    if (![Number(line.debit || 0), Number(line.credit || 0), Number(line.exchangeRate || 1)].every(Number.isFinite) || Number(line.debit || 0) < 0 || Number(line.credit || 0) < 0 || (Number(line.debit) > 0 && Number(line.credit) > 0) || Number(line.exchangeRate || 1) <= 0) {
      throw Object.assign(new Error('Use nonnegative amounts on one side of each line and a positive exchange rate'), { statusCode: 400 });
    }
    const ar = /accounts? receivable|trade receivable/i.test(account.name) || ['AR', '1100'].includes(account.code);
    const ap = /accounts? payable|trade payable/i.test(account.name) || ['AP', '2100'].includes(account.code);
    if (ar || ap) {
      const party = ar
        ? line.customerId && await db.customer.findUnique({ where: { id: line.customerId } })
        : line.supplierId && await db.suppliers.findUnique({ where: { id: line.supplierId } });
      if (!party || currencyCode(party.currency) !== currencyCode(line.currency)) throw Object.assign(new Error(`Select a ${ar ? 'customer' : 'supplier'} and use its currency on the control account line`), { statusCode: 400 });
    } else if (line.customerId || line.supplierId) throw Object.assign(new Error('Party selection is only available on AR and AP lines'), { statusCode: 400 });
  }
}

// Journal Entries
app.get('/api/journal-entries', async (req, res) => {
  try {
    const entries = await prisma.journalEntry.findMany({
      include: {
        lines: {
          include: { account: true }
        }
      },
      orderBy: { date: 'desc' }
    });
    res.json(entries);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/journal-entries/:id', async (req, res) => {
  try {
    const entry = await prisma.journalEntry.findUnique({
      where: { id: req.params.id },
      include: {
        lines: {
          include: { account: true }
        }
      }
    });
    if (!entry) return res.status(404).json({ error: 'Journal entry not found' });
    res.json(entry);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/journal-entries', async (req, res) => {
  try {
    const { reference, date, description, currency, exchangeRate, lines } = req.body;
    await checkLockDate(prisma, date);
    const finalRef = reference || await generateNextReference('journal-entry');
    const docDate = date ? new Date(date) : new Date();
    const curr = currency || 'ZMW';
    const rate = Number(exchangeRate) || 1;

    await validateJournalParties(prisma, lines || []);
    let totalDebit = 0;
    let totalCredit = 0;
    const parsedLines = (lines || []).map((l: any) => {
      const lineCurr = l.currency || curr;
      const lineRate = lineCurr === 'ZMW' ? 1 : (Number(l.exchangeRate) || rate);
      const rawDebit = Number(l.debit) || 0;
      const rawCredit = Number(l.credit) || 0;
      const foreignDebit = Number(l.foreignDebit) || (lineCurr !== 'ZMW' ? rawDebit : 0);
      const foreignCredit = Number(l.foreignCredit) || (lineCurr !== 'ZMW' ? rawCredit : 0);
      const baseDebit = lineCurr !== 'ZMW' ? Math.round(foreignDebit * lineRate * 100) / 100 : rawDebit;
      const baseCredit = lineCurr !== 'ZMW' ? Math.round(foreignCredit * lineRate * 100) / 100 : rawCredit;
      totalDebit = Math.round((totalDebit + baseDebit) * 100) / 100;
      totalCredit = Math.round((totalCredit + baseCredit) * 100) / 100;
      return {
        accountId: l.accountId,
        description: l.description || '',
        customerId: l.customerId || null,
        supplierId: l.supplierId || null,
        debit: baseDebit,
        credit: baseCredit,
        foreignDebit,
        foreignCredit,
        currency: lineCurr,
        exchangeRate: lineRate
      };
    });

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return res.status(400).json({
        error: `Journal entry is out of balance. Total Debit: ${totalDebit}, Total Credit: ${totalCredit}`
      });
    }

    const created = await prisma.$transaction(async (tx) => {
      const je = await tx.journalEntry.create({
        data: {
          reference: finalRef,
          date: docDate,
          description: description || '',
          currency: curr,
          exchangeRate: rate,
          totalDebit,
          totalCredit,
          lines: {
            create: parsedLines
          }
        },
        include: { lines: true }
      });
      await postJournalEntryDoc(tx, je);
      return je;
    });

    res.status(201).json(created);
  } catch (err: any) {
    console.error('[JOURNAL ENTRY POST ERROR]:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put('/api/journal-entries/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const { reference, date, description, currency, exchangeRate, lines } = req.body;
    await checkLockDate(prisma, date);
    const docDate = date ? new Date(date) : new Date();
    const curr = currency || 'ZMW';
    const rate = Number(exchangeRate) || 1;

    await validateJournalParties(prisma, lines || []);
    let totalDebit = 0;
    let totalCredit = 0;
    const parsedLines = (lines || []).map((l: any) => {
      const lineCurr = l.currency || curr;
      const lineRate = lineCurr === 'ZMW' ? 1 : (Number(l.exchangeRate) || rate);
      const rawDebit = Number(l.debit) || 0;
      const rawCredit = Number(l.credit) || 0;
      const foreignDebit = Number(l.foreignDebit) || (lineCurr !== 'ZMW' ? rawDebit : 0);
      const foreignCredit = Number(l.foreignCredit) || (lineCurr !== 'ZMW' ? rawCredit : 0);
      const baseDebit = lineCurr !== 'ZMW' ? Math.round(foreignDebit * lineRate * 100) / 100 : rawDebit;
      const baseCredit = lineCurr !== 'ZMW' ? Math.round(foreignCredit * lineRate * 100) / 100 : rawCredit;
      totalDebit = Math.round((totalDebit + baseDebit) * 100) / 100;
      totalCredit = Math.round((totalCredit + baseCredit) * 100) / 100;
      return {
        accountId: l.accountId,
        description: l.description || '',
        customerId: l.customerId || null,
        supplierId: l.supplierId || null,
        debit: baseDebit,
        credit: baseCredit,
        foreignDebit,
        foreignCredit,
        currency: lineCurr,
        exchangeRate: lineRate
      };
    });

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return res.status(400).json({
        error: `Journal entry is out of balance. Total Debit: ${totalDebit}, Total Credit: ${totalCredit}`
      });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await tx.journalEntryLine.deleteMany({ where: { journalId: id } });
      const je = await tx.journalEntry.update({
        where: { id },
        data: {
          reference,
          date: docDate,
          description: description || '',
          currency: curr,
          exchangeRate: rate,
          totalDebit,
          totalCredit,
          lines: {
            create: parsedLines
          }
        },
        include: { lines: true }
      });
      await postJournalEntryDoc(tx, je);
      return je;
    });

    res.json(updated);
  } catch (err: any) {
    console.error('[JOURNAL ENTRY PUT ERROR]:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete('/api/journal-entries/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.$transaction(async (tx) => {
      await reverseJournal(tx, id);
      await tx.journalEntryLine.deleteMany({ where: { journalId: id } });
      await tx.journalEntry.delete({ where: { id } });
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Employees (person master used by expense claims and payslips)
app.get('/api/employees', async (_req, res) => {
  try {
    await ensureHrTables(prisma);
    const employees = await prisma.employee.findMany({
      include: { payers: { select: { id: true, code: true, name: true, inactive: true } } },
      orderBy: { name: 'asc' }
    });
    res.json(employees);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/employees/:id', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const employee = await prisma.employee.findUnique({
      where: { id: req.params.id },
      include: { payers: true }
    });
    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    res.json(employee);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/employees', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const data = employeePayload(req.body);
    if (!data.name) return res.status(400).json({ error: 'Employee name is required' });
    if (!data.code) data.code = await generateNextReference('employee');
    const result = await prisma.employee.create({ data });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/employees/:id', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const data = employeePayload(req.body);
    if (!data.name) return res.status(400).json({ error: 'Employee name is required' });
    const result = await prisma.employee.update({ where: { id: req.params.id }, data });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/employees/:id/make-payer', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const employee = await prisma.employee.findUnique({ where: { id: req.params.id } });
    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    const existing = await prisma.expenseClaimPayer.findFirst({ where: { employeeId: employee.id } });
    if (existing) return res.json(existing);
    const result = await prisma.expenseClaimPayer.create({
      data: {
        name: employee.name,
        code: req.body.code || `PAYER-${employee.code || Date.now()}`,
        employeeId: employee.id,
      }
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Expense Claim Payers
app.get('/api/expense-claim-payers', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const payers = await prisma.expenseClaimPayer.findMany({
      include: { employee: { select: { id: true, code: true, name: true, department: true } } },
      orderBy: { name: 'asc' }
    });
    res.json(payers);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/expense-claim-payers', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const { name, code, employeeId } = req.body;
    let payerName = String(name || '').trim();
    if (employeeId && !payerName) {
      const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
      payerName = employee?.name || '';
    }
    if (!payerName) return res.status(400).json({ error: 'Payer name is required' });
    const result = await prisma.expenseClaimPayer.create({
      data: {
        name: payerName,
        code: code || 'PAYER-' + Date.now(),
        employeeId: employeeId || null,
      },
      include: { employee: true }
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/expense-claim-payers/:id', async (req, res) => {
  try {
    await ensureHrTables(prisma);
    const { name, code, employeeId, inactive } = req.body;
    const result = await prisma.expenseClaimPayer.update({
      where: { id: req.params.id },
      data: {
        name: name != null ? String(name).trim() : undefined,
        code: code != null ? String(code).trim() : undefined,
        employeeId: employeeId === '' ? null : (employeeId || undefined),
        inactive: typeof inactive === 'boolean' ? inactive : undefined,
      },
      include: { employee: true }
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Expense Claims
app.get('/api/expense-claims', async (req, res) => {
  try {
    const claims = await prisma.expenseClaim.findMany({
      include: { payer: true, items: true },
      orderBy: { date: 'desc' }
    });
    res.json(claims);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/expense-claims/:id', async (req, res) => {
  try {
    const claim = await prisma.expenseClaim.findUnique({
      where: { id: req.params.id },
      include: { payer: true, items: { include: { account: true } } }
    });
    if (!claim) return res.status(404).json({ error: 'Expense Claim not found' });
    res.json(claim);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/expense-claims', async (req, res) => {
  try {
    const { date, reference, payerId, payee, currency, description, amountsAreTaxInclusive, items, division } = req.body;
    
    const result = await prisma.$transaction(async (tx) => {
      const claim = await tx.expenseClaim.create({
        data: {
          date: new Date(date),
          reference: reference || await generateNextReference('expense-claim', tx),
          payerId,
          payee,
          currency,
          description,
          amountsAreTaxInclusive,
          division: division || 'General',
          items: {
            create: items.map((item: any) => ({
              accountId: item.account,
              description: item.description,
              qty: Number(item.qty || 1),
              unitPrice: Number(item.unitPrice || 0),
              taxCode: item.taxCode,
              taxAmount: Number(item.taxAmount || 0)
            }))
          }
        },
        include: { items: true }
      });
      await postExpenseClaim(tx, claim);
      return claim;
    });

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/expense-claims/:id', async (req, res) => {
  try {
    const { date, reference, payerId, payee, currency, description, amountsAreTaxInclusive, items, division } = req.body;
    const result = await prisma.$transaction(async (tx) => {
      await tx.expenseClaimLine.deleteMany({
        where: { expenseClaimId: req.params.id }
      });
      const claim = await tx.expenseClaim.update({
        where: { id: req.params.id },
        data: {
          date: date ? new Date(date) : undefined,
          reference,
          payerId,
          payee,
          currency,
          description,
          amountsAreTaxInclusive,
          division: division || 'General',
          items: {
            create: (items || []).map((item: any) => ({
              accountId: item.account || item.accountId,
              description: item.description,
              qty: Number(item.qty || 1),
              unitPrice: Number(item.unitPrice || 0),
              taxCode: item.taxCode,
              taxAmount: Number(item.taxAmount || 0)
            }))
          }
        },
        include: { items: true }
      });
      await postExpenseClaim(tx, claim);
      return claim;
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Transaction Items API
app.get('/api/transaction-items', async (req, res) => {
  try {
    const items = await prisma.transactionItem.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(items);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/transaction-items', async (req, res) => {
  try {
    const data = req.body;
    const newItem = await prisma.transactionItem.create({ data });
    res.json(newItem);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/transaction-items/:id', async (req, res) => {
  try {
    const data = req.body;
    const updatedItem = await prisma.transactionItem.update({
      where: { id: req.params.id },
      data
    });
    res.json(updatedItem);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/transaction-items/:id', async (req, res) => {
  try {
    await prisma.transactionItem.delete({
      where: { id: req.params.id }
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN: ACTIVITY LOGGING MIDDLEWARE
// Logs every mutating request (POST / PUT / PATCH / DELETE) automatically
// ─────────────────────────────────────────────────────────────────────────────

const ACTIVITY_MODULE_MAP: Record<string, string> = {
  'invoices': 'Sales Invoice',
  'sales-orders': 'Sales Order',
  'sales-quotes': 'Sales Quote',
  'delivery-notes': 'Delivery Note',
  'credit-notes': 'Credit Note',
  'receipts': 'Receipt',
  'purchase-orders': 'Purchase Order',
  'purchase-invoices': 'Purchase Invoice',
  'purchase-quotes': 'Purchase Enquiry',
  'goods-received-notes': 'Goods Receipt Note',
  'payments': 'Payment',
  'debit-notes': 'Debit Note',
  'customers': 'Customer',
  'suppliers': 'Supplier',
  'inventory-items': 'Inventory Item',
  'inventory-transfers': 'Inventory Transfer',
  'inventory-write-offs': 'Inventory Write-off',
  'accounts': 'Account',
  'tax-codes': 'Tax Code',
  'auth': 'Authentication',
};

function getModuleFromUrl(url: string): string {
  const parts = url.replace('/api/', '').split('/');
  const key = parts[0];
  return ACTIVITY_MODULE_MAP[key] || key.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function getActionFromMethod(method: string): string {
  const map: Record<string, string> = { POST: 'CREATE', PUT: 'UPDATE', PATCH: 'UPDATE', DELETE: 'DELETE', GET: 'VIEW' };
  return map[method] || method;
}

// Async fire-and-forget logger — never blocks the request
async function logActivity(req: any, action?: string, module?: string, reference?: string, details?: string) {
  try {
    const user = req.user;
    await (prisma as any).activityLog.create({
      data: {
        userId: user?.userId || null,
        userName: user?.email || 'System',
        userRole: user?.role || 'Unknown',
        action: action || getActionFromMethod(req.method),
        module: module || getModuleFromUrl(req.url),
        reference: reference || null,
        details: details || null,
        ipAddress: req.ip || req.headers['x-forwarded-for'] || 'unknown',
      }
    });
  } catch (_) {
    // silently ignore log errors — never block the main request
  }
}

// Middleware: auto-log all mutating routes
app.use((req: any, res: any, next: any) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.url.startsWith('/api/')) {
    const originalJson = res.json.bind(res);
    res.json = (body: any) => {
      if (res.statusCode < 400) {
        const ref = body?.reference || body?.id || undefined;
        logActivity(req, getActionFromMethod(req.method), getModuleFromUrl(req.url), ref);
      }
      return originalJson(body);
    };
  }
  next();
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN: ACTIVITY LOGS API
// ─────────────────────────────────────────────────────────────────────────────

app.get('/api/admin/activity-logs', async (req: any, res: any) => {
  try {
    const { module, action, user, from, to, limit = '200' } = req.query;
    const where: any = {};
    if (module) where.module = { contains: module, mode: 'insensitive' };
    if (action) where.action = action;
    if (user) where.OR = [
      { userName: { contains: user, mode: 'insensitive' } },
      { userRole: { contains: user, mode: 'insensitive' } }
    ];
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from as string);
      if (to) where.createdAt.lte = new Date(to as string);
    }
    const logs = await (prisma as any).activityLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: parseInt(limit as string)
    });
    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/activity-logs', async (req: any, res: any) => {
  try {
    const { olderThanDays = '90' } = req.query;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - parseInt(olderThanDays as string));
    const result = await (prisma as any).activityLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
    res.json({ deleted: result.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN: DATABASE BACKUP API
// ─────────────────────────────────────────────────────────────────────────────

const path = require('path');
const { mkdirSync, existsSync, statSync, unlinkSync } = require('fs');

const BACKUP_DIR = path.join(__dirname, '..', 'backups');
try { mkdirSync(BACKUP_DIR, { recursive: true }); } catch (_) {}

function findPgDump(): string {
  const candidates = [
    'C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_dump.exe',
    'pg_dump',
  ];
  for (const c of candidates) {
    if (c === 'pg_dump' || existsSync(c)) return c;
  }
  return 'pg_dump';
}

app.get('/api/admin/backups', async (req: any, res: any) => {
  try {
    const records = await (prisma as any).backupRecord.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100
    });
    
    // Fix: BigInt cannot be serialized to JSON natively
    const formattedRecords = records.map((r: any) => ({
      ...r,
      sizeBytes: r.sizeBytes ? Number(r.sizeBytes) : null
    }));
    
    res.json(formattedRecords);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/backups', async (req: any, res: any) => {
  const user = req.user;
  const triggeredBy = user?.email || 'Manual';
  const now = new Date();
  const filename = `backup_${now.toISOString().replace(/[:.]/g, '-').slice(0, 19)}.dump`;
  const filePath = path.join(BACKUP_DIR, filename);

  // Create a pending record
  let record: any;
  try {
    record = await (prisma as any).backupRecord.create({
      data: { filename, status: 'Running', triggeredBy, notes: req.body?.notes || null }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }

  res.json({ message: 'Backup started', id: record.id, filename });

  // Run pg_dump in the background
  try {
    const dbUrl = process.env.DATABASE_URL || '';
    const match = dbUrl.match(/postgresql:\/\/([^:]+):([^@]+)@([^:]+):(\d+)\/(.+)/);
    if (!match) throw new Error('Cannot parse DATABASE_URL');
    const [, dbUser, dbPass, dbHost, dbPort, dbName] = match;

    const pgDump = findPgDump();
    await new Promise<void>((resolve, reject) => {
      const proc = require('child_process').spawn(pgDump, [
        '-h', dbHost, '-p', dbPort, '-U', dbUser, '-d', dbName, '-Fc', '-f', filePath
      ], { env: { ...process.env, PGPASSWORD: dbPass } });
      proc.on('close', (code: number) => code === 0 ? resolve() : reject(new Error(`pg_dump exited with code ${code}`)));
    });

    const sizeBytes = statSync(filePath).size;
    await (prisma as any).backupRecord.update({
      where: { id: record.id },
      data: { status: 'Completed', sizeBytes }
    });
    logActivity(req, 'BACKUP', 'Database Backup', filename, `Size: ${sizeBytes} bytes`);
  } catch (err: any) {
    await (prisma as any).backupRecord.update({
      where: { id: record.id },
      data: { status: 'Failed', notes: err.message }
    }).catch(() => {});
  }
});

app.get('/api/admin/backups/:id/download', async (req: any, res: any) => {
  try {
    const record = await (prisma as any).backupRecord.findUnique({ where: { id: req.params.id } });
    if (!record) return res.status(404).json({ error: 'Not found' });
    
    const filePath = path.join(BACKUP_DIR, record.filename);
    if (!existsSync(filePath)) return res.status(404).json({ error: 'File not found on disk' });

    res.download(filePath, record.filename);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/backups/:id', async (req: any, res: any) => {
  try {
    const record = await (prisma as any).backupRecord.findUnique({ where: { id: req.params.id } });
    if (!record) return res.status(404).json({ error: 'Not found' });
    // Delete file if exists
    try {
      unlinkSync(path.join(BACKUP_DIR, record.filename));
    } catch (_) {}
    await (prisma as any).backupRecord.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reports/unrealized-fx', async (_req, res) => {
  try {
    const rows = await unrealizedFxReport(prisma);
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

registerPhase5Routes(app, prisma);
registerPayrollRoutes(app, prisma);
registerMilReportRoutes(app, prisma);
registerPostingReports(app, prisma);
registerPostingSettings(app, prisma);

app.use((req: any, res: any) => {
  console.log(`[404] ${req.method} ${req.url}`);
  res.status(404).json({
    error: 'Route not found',
    method: req.method,
    url: req.url
  });
});
if (require.main === module) {
    ensureAllocationTables(prisma)
      .then(() => ensureMultiCurrencyColumns(prisma))
      .then(() => ensureHrTables(prisma))
      .then(() => ensurePayrollTables(prisma))
      .then(() => ensurePhase5Tables(prisma))
      .then(() => {
        app.listen(PORT, () => console.log(`🚀 ERP Backend running at http://localhost:${PORT}`));
      })
      .then(() => backfillUnpostedDocuments(prisma))
      .then((result) => console.log('[ledger] backfill complete', JSON.stringify(result)))
      .catch((err) => { console.error('[startup] initialization failed', err); process.exitCode = 1; });
}
export default app;

// Trigger restart
