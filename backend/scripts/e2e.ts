/**
 * End-to-end test of sign-up, access control and the full Pulse Save lifecycle over real HTTP.
 * Uses a throwaway in-memory MongoDB, so it never touches backend/.mongo-data.
 * Run with: npm run test:e2e
 */
import { createHmac } from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Types } from 'mongoose';

const PASSWORD = 'Password@123';
let passed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed += 1;
  } else {
    failures.push(name);
    console.error(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail));
  }
}

async function main() {
  const mongo = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongo.getUri('p2p_e2e');
  process.env.NODE_ENV = 'test';
  process.env.MATCH_PRICE_TOLERANCE_PCT = '2';
  process.env.INTERNAL_SIGNUP_CODE = '';
  // Whatever the developer's backend/.env says, the run starts with email off and no real Gemini or cron key:
  // the mail tests switch each on themselves, against fakes.
  process.env.EMAIL_PROVIDER = 'off';
  process.env.GEMINI_API_KEY = '';
  process.env.CRON_SECRET = '';

  const { default: mongoose } = await import('mongoose');
  const { connectDatabase, disconnectDatabase } = await import('../src/config/db');
  const { seedData } = await import('../src/seed/seed');
  const { createApp } = await import('../src/app');
  const { User } = await import('../src/models/User');
  const { PurchaseOrder } = await import('../src/models/PurchaseOrder');
  const { Invoice } = await import('../src/models/Invoice');
  const { env } = await import('../src/config/env');

  await connectDatabase();
  // OCR never reaches Gemini from the tests: off unless a test swaps in its own fake
  const { setOcrClient } = await import('../src/services/ocr.service');
  setOcrClient({ isConfigured: () => false, read: async () => ({}) });
  const app = createApp();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  type Res = { status: number; body: any; headers: Headers };
  const call = async (method: string, path: string, token?: string, body?: unknown): Promise<Res> => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  const login = async (account: string) => {
    const res = await call('POST', '/auth/login', undefined, { email: `${account}@p2p.local`, password: PASSWORD });
    if (res.status !== 200) throw new Error(`Demo login failed for ${account}: ${JSON.stringify(res.body)}`);
    return res.body.token as string;
  };

  // ---- A real install: empty database, no seed data ---------------------------------------
  const emptyOptions = await call('GET', '/auth/signup-options');
  check('signup options on an empty database is 200 with no departments', emptyOptions.status === 200 && emptyOptions.body.departments.length === 0, emptyOptions);
  const firstAdmin = await call('POST', '/auth/register-internal', undefined, { role: 'ADMIN', name: 'Real Admin', email: 'owner@company.test', password: PASSWORD });
  check('first real admin signs up and is signed in', firstAdmin.status === 201 && !!firstAdmin.body.token, firstAdmin.body);
  const newDept = await call('POST', '/admin/departments', firstAdmin.body.token, { name: 'Facilities', code: 'FAC', budget: { fiscalYear: '2026-27', allocated: 100000 } });
  check('real admin creates a department', newDept.status === 201, newDept.body);
  const liveOptions = await call('GET', '/auth/signup-options');
  check('new department is offered at once', liveOptions.body.departments.some((d: { code: string }) => d.code === 'FAC'), liveOptions.body);
  const realRequester = await call('POST', '/auth/register-internal', undefined, { role: 'REQUESTER', name: 'Real Requester', email: 'req@company.test', password: PASSWORD, department: newDept.body._id });
  check('real requester signs up against that department', realRequester.status === 201, realRequester.body);
  await call('PATCH', `/admin/departments/${newDept.body._id}`, firstAdmin.body.token, { isActive: false });
  check('deactivated department is no longer offered', !(await call('GET', '/auth/signup-options')).body.departments.some((d: { code: string }) => d.code === 'FAC'));
  await seedData();

  // ---- Phase 4: every demo account signs in --------------------------------------------
  const accounts = ['requester', 'hod.it', 'hod.ops', 'procurement', 'store', 'finance', 'auditor', 'vendor1', 'vendor2', 'admin'];
  const t: Record<string, string> = {};
  for (const a of accounts) t[a] = await login(a);
  check('all 10 demo accounts sign in', Object.keys(t).length === 10);

  // ---- Phase 1: sign-up rules ----------------------------------------------------------
  const options = (await call('GET', '/auth/signup-options')).body;
  const it = options.departments.find((d: { code: string }) => d.code === 'IT');
  check('signup options list claimed master roles', ['ADMIN', 'AUDITOR', 'FINANCE', 'STORE'].every((r) => options.claimedRoles.includes(r)));

  const vendorForm = (n: number, gstin: string, pan: string) => ({
    companyName: `New Vendor ${n}`, contactPerson: 'Contact Person', email: `newvendor${n}@test.local`, phone: '9876543210', password: PASSWORD, gstin, pan, categories: [],
  });
  const newVendor = await call('POST', '/auth/register-vendor', undefined, vendorForm(1, '27AAAAA1111A1Z5', 'AAAAA1111A'));
  check('vendor can sign up', newVendor.status === 201 && !!newVendor.body.token, newVendor.body);
  check('second vendor can sign up', (await call('POST', '/auth/register-vendor', undefined, vendorForm(2, '27BBBBB2222B1Z5', 'BBBBB2222B'))).status === 201);
  check('vendor sign-up needs matching PAN and GSTIN', (await call('POST', '/auth/register-vendor', undefined, vendorForm(3, '27CCCCC3333C1Z5', 'AAAAA1111A'))).status === 422);
  const noTax = await call('POST', '/auth/register-vendor', undefined, { companyName: 'No Tax', contactPerson: 'No Tax', email: 'notax@test.local', password: PASSWORD, categories: [] });
  check('vendor sign-up needs phone, PAN and GSTIN', noTax.status === 422, noTax.body);

  for (const role of ['ADMIN', 'AUDITOR', 'FINANCE', 'STORE']) {
    const dup = await call('POST', '/auth/register-internal', undefined, { role, name: 'Second Account', email: `second.${role}@test.local`, password: PASSWORD });
    check(`duplicate ${role} sign-up is rejected`, dup.status === 409 && /Single Master/.test(dup.body.message), dup.body);
  }
  const dupHod = await call('POST', '/auth/register-internal', undefined, { role: 'HOD', name: 'Second Hod', email: 'second.hod@test.local', password: PASSWORD, department: it._id });
  check('duplicate HOD in a department is rejected', dupHod.status === 409, dupHod.body);

  const adminDup = await call('POST', '/admin/users', t.admin, { name: 'Second Store', email: 'second.store@test.local', password: PASSWORD, role: 'STORE', doaLimit: 0 });
  check('admin cannot create a second master account', adminDup.status === 409 && /Single Master/.test(adminDup.body.message), adminDup.body);
  const requesterId = (await call('GET', '/auth/me', t.requester)).body._id;
  const promote = await call('PATCH', `/admin/users/${requesterId}`, t.admin, { role: 'STORE' });
  check('admin cannot promote a user into a taken master role', promote.status === 409, promote.body);
  let dbRejected = false;
  try {
    await User.create({ name: 'Direct', email: 'direct@test.local', password: PASSWORD, role: 'STORE' });
  } catch (err) {
    dbRejected = (err as { code?: number }).code === 11000;
  }
  check('database index rejects a second master account', dbRejected);

  const race = await Promise.all(
    [1, 2].map((n) => call('POST', '/admin/departments', t.admin, { name: `Race Dept ${n}`, code: `RACE${n}`, budget: { fiscalYear: '2026-27', allocated: 1000 } })),
  );
  const raceHods = await Promise.all(
    [1, 2, 3].map((n) => call('POST', '/auth/register-internal', undefined, { role: 'HOD', name: `Racer ${n}`, email: `racer${n}@test.local`, password: PASSWORD, department: race[0].body._id })),
  );
  check('concurrent HOD sign-ups: exactly one wins', raceHods.filter((r) => r.status === 201).length === 1, raceHods.map((r) => r.status));

  const pending = await call('POST', '/auth/register-internal', undefined, { role: 'PROCUREMENT', name: 'New Buyer', email: 'buyer@test.local', password: PASSWORD });
  check('internal sign-up without a master limit is created without a session', pending.status === 201 && !pending.body.token, pending.body);
  check('pending account cannot sign in', (await call('POST', '/auth/login', undefined, { email: 'buyer@test.local', password: PASSWORD })).status === 401);
  const buyer = (await call('GET', '/admin/users?role=PROCUREMENT', t.admin)).body.find((u: { email: string }) => u.email === 'buyer@test.local');
  await call('PATCH', `/admin/users/${buyer._id}`, t.admin, { isActive: true });
  check('account signs in once an admin activates it', (await call('POST', '/auth/login', undefined, { email: 'buyer@test.local', password: PASSWORD })).status === 200);

  const secondSession = await login('finance');
  check('a master account can hold several live sessions', (await call('GET', '/auth/me', t.finance)).status === 200 && (await call('GET', '/auth/me', secondSession)).status === 200);
  const wrongCard = await call('POST', '/auth/login', undefined, { email: 'finance@p2p.local', password: PASSWORD, roles: ['ADMIN'] });
  check('login is refused on the wrong role card', wrongCard.status === 403, wrongCard.body);
  const wrongPwdCard = await call('POST', '/auth/login', undefined, { email: 'finance@p2p.local', password: 'wrong-password', roles: ['ADMIN'] });
  check('role card does not reveal a role without the password', wrongPwdCard.status === 401);
  for (const role of ['QC', 'AP', 'TREASURY']) {
    const merged = await call('POST', '/auth/register-internal', undefined, { role, name: 'Merged Role', email: `merged.${role}@test.local`, password: PASSWORD });
    check(`nobody can sign up as the merged role ${role}`, merged.status === 422, merged.body);
    check(`an admin cannot create the merged role ${role}`, (await call('POST', '/admin/users', t.admin, { name: 'Merged Role', email: `merged2.${role}@test.local`, password: PASSWORD, role, doaLimit: 0 })).status === 422);
  }
  for (const account of ['qc', 'ap', 'treasury']) {
    check(`the ${account} demo account is gone`, (await call('POST', '/auth/login', undefined, { email: `${account}@p2p.local`, password: PASSWORD })).status === 401);
  }
  check('the QC screens are gone', (await call('GET', '/qc/inspections', t.store)).status === 404);

  // ---- Phase 2: RBAC -------------------------------------------------------------------
  const readable = ['/requisitions', '/vendors', '/sourcing/rfqs', '/sourcing/dashboard', '/purchase-orders', '/grn', '/grn/inventory', '/invoices', '/treasury/queue', '/treasury/payments', '/admin/users', '/admin/departments', '/admin/doa-rules', '/audit/activity', '/audit/matching', '/audit/compliance', '/audit/awards', '/grn/returns', '/grn/inventory/near-expiry', '/service-entries', '/journey'];
  for (const path of readable) {
    const res = await call('GET', path, t.auditor);
    check(`auditor can read ${path}`, res.status === 200, res.body);
  }
  const denied: [string, string, string][] = [
    ['requester', 'GET', '/grn'], ['requester', 'GET', '/treasury/queue'], ['requester', 'GET', '/admin/users'], ['requester', 'GET', '/audit/activity'],
    ['store', 'GET', '/requisitions'], ['store', 'GET', '/treasury/queue'], ['store', 'GET', '/sourcing/rfqs'],
    ['finance', 'POST', '/grn'], ['finance', 'GET', '/audit/activity'],
    ['vendor1', 'GET', '/admin/users'], ['vendor1', 'GET', '/requisitions'], ['vendor1', 'GET', '/sourcing/dashboard'], ['vendor1', 'GET', '/vendors'],
    ['hod.it', 'GET', '/admin/users'], ['procurement', 'GET', '/audit/activity'],
  ];
  for (const [who, method, path] of denied) {
    const res = await call(method, path, t[who], method === 'POST' ? {} : undefined);
    check(`${who} is refused ${method} ${path}`, res.status === 403, res.status);
  }
  check('no token is refused', (await call('GET', '/purchase-orders')).status === 401);

  // ---- Phase 3, stage 1: PR and budget lock ---------------------------------------------
  const budget = async () => (await call('GET', '/admin/departments', t.admin)).body.find((d: { code: string }) => d.code === 'IT').budget;
  const createPr = await call('POST', '/requisitions', t.requester, { department: it._id,
    title: 'Laptops', priority: 'HIGH', items: [{ description: 'Laptop', quantity: 10, uom: 'EA', estimatedUnitPrice: 50000 }],
  });
  check('requester creates a PR', createPr.status === 201, createPr.body);
  const pr = createPr.body;
  check('only requesters create PRs', (await call('POST', '/requisitions', t['hod.it'], { title: 'Nope', priority: 'LOW', items: [{ description: 'x', quantity: 1, uom: 'EA', estimatedUnitPrice: 1 }] })).status === 403);
  await call('POST', `/requisitions/${pr._id}/submit`, t.requester);
  check('HOD of another department cannot approve', (await call('POST', `/requisitions/${pr._id}/approve`, t['hod.ops'], {})).status >= 403);
  check('auditor cannot approve a PR', (await call('POST', `/requisitions/${pr._id}/approve`, t.auditor, {})).status === 403);
  const committedBefore = (await budget()).committed;
  const approvePr = await call('POST', `/requisitions/${pr._id}/approve`, t['hod.it'], { remarks: 'OK' });
  check('HOD approves the PR', approvePr.status === 200, approvePr.body);
  check('approval locks the budget', (await budget()).committed === committedBefore + 500000);

  // ---- Stage 2: sourcing -----------------------------------------------------------------
  const rfqRes = await call('POST', '/sourcing/rfqs', t.procurement, { title: 'Laptop RFQ', requisitionIds: [pr._id], invitedVendorIds: [], closeAt: new Date(Date.now() + 3_600_000).toISOString() });
  check('procurement floats an RFQ', rfqRes.status === 201, rfqRes.body);
  const rfq = rfqRes.body;
  await call('POST', `/sourcing/rfqs/${rfq._id}/publish`, t.procurement);
  const itemId = rfq.items[0]._id;
  const bid = (token: string, unitPrice: number) => call('POST', `/sourcing/rfqs/${rfq._id}/bids`, token, { items: [{ rfqItemId: itemId, unitPrice }], deliveryDays: 7 });
  check('pending vendor cannot bid', (await bid(newVendor.body.token, 40000)).status === 403);
  const bid1 = await bid(t.vendor1, 48000);
  const bid2 = await bid(t.vendor2, 45000);
  check('both vendors bid', bid1.status === 201 && bid2.status === 201, [bid1.body, bid2.body]);
  check('a bid response cannot reveal the lowest rival quote', bid1.body.priceScore === undefined && bid1.body.qualityScore === undefined, bid1.body);

  // A high technical score on the dearer bid must not move it ahead of the cheaper one.
  await call('PATCH', `/sourcing/bids/${bid1.body._id}/quality-score`, t.procurement, { qualityScore: 100 });
  await call('PATCH', `/sourcing/bids/${bid2.body._id}/quality-score`, t.procurement, { qualityScore: 1 });
  const dashboard = (await call('GET', '/sourcing/dashboard', t.procurement)).body.rfqs[0];
  check('live ranking is by lowest price', dashboard.rankings[0].rank === 1 && dashboard.rankings[0].totalAmount === 450000 && dashboard.rankings[1].totalAmount === 480000, dashboard.rankings);
  const vendorView = (await call('GET', `/sourcing/rfqs/${rfq._id}/bids`, t.vendor1)).body;
  check('vendor sees own rank but no competitor bid', vendorView.bid.rank === 2 && !Array.isArray(vendorView) && vendorView.totalBids === 2);

  await call('POST', `/sourcing/rfqs/${rfq._id}/close`, t.procurement);
  // Everything a vendor can read about this RFQ, to compare across the award.
  const vendorRfqRead = async (token: string) => ({
    row: ((await call('GET', '/sourcing/rfqs', token)).body as any[]).find((r) => r._id === rfq._id),
    detail: (await call('GET', `/sourcing/rfqs/${rfq._id}`, token)).body,
    bids: (await call('GET', `/sourcing/rfqs/${rfq._id}/bids`, token)).body,
  });
  const nonBidder = newVendor.body.token;
  const loserBeforeAward = await vendorRfqRead(t.vendor2);
  const nonBidderBeforeAward = await vendorRfqRead(nonBidder);
  check('closed bid shows no rank or bid count', loserBeforeAward.bids.bid.rank === undefined && loserBeforeAward.bids.totalBids === undefined, loserBeforeAward.bids);
  const noWhy = await call('POST', `/sourcing/rfqs/${rfq._id}/award`, t.procurement, { bidId: bid1.body._id });
  check('non-L1 award without justification is refused', noWhy.status === 422, noWhy.body);
  const blankWhy = await call('POST', `/sourcing/rfqs/${rfq._id}/award`, t.procurement, { bidId: bid1.body._id, justification: '                ' });
  check('blank justification is refused', blankWhy.status === 422, blankWhy.body);
  const why = 'Vendor 1 offers 3 year on-site warranty that L1 does not';
  const award = await call('POST', `/sourcing/rfqs/${rfq._id}/award`, t.procurement, { bidId: bid1.body._id, justification: why });
  check('non-L1 award with justification succeeds', award.status === 200, award.body);

  // ---- PO under Delegation of Authority ---------------------------------------------------
  const po = award.body.po;
  check('award generates the PO', !!po?.poNumber, award.body);
  const storedPo = await call('GET', `/purchase-orders/${po._id}`, t.procurement);
  check('PO is stored in the database', storedPo.status === 200 && storedPo.body.poNumber === po.poNumber && storedPo.body.grandTotal === 566400, storedPo.body);
  const listedFor = async (who: string, params = '') =>
    ((await call('GET', `/purchase-orders${params}`, t[who])).body as { _id: string }[]).some((p) => p._id === po._id);
  for (const who of ['procurement', 'hod.it', 'requester', 'finance', 'store', 'auditor', 'admin']) {
    check(`new PO appears for ${who}`, await listedFor(who));
  }
  check('other department HOD does not see the PO', !(await listedFor('hod.ops')));
  check('vendor does not see the PO before it is issued', !(await listedFor('vendor1')));
  check('requisition is marked PO created', (await call('GET', `/requisitions/${pr._id}`, t.requester)).body.status === 'PO_CREATED');
  const rfqRow = ((await call('GET', '/sourcing/rfqs', t.procurement)).body as any[]).find((r) => r._id === rfq._id);
  check('RFQ links to its PO', rfqRow.purchaseOrder?.poNumber === po.poNumber, rfqRow.purchaseOrder);

  // Award privacy: only the winner may tell that this RFQ was awarded.
  const loserAfterAward = await vendorRfqRead(t.vendor2);
  check('losing vendor reads exactly the same before and after the award', JSON.stringify(loserAfterAward) === JSON.stringify(loserBeforeAward), [loserBeforeAward, loserAfterAward]);
  check('vendor who did not bid reads exactly the same before and after the award', JSON.stringify(await vendorRfqRead(nonBidder)) === JSON.stringify(nonBidderBeforeAward));
  check('losing vendor sees the RFQ as closed and their bid as submitted', loserAfterAward.row.status === 'CLOSED' && loserAfterAward.detail.status === 'CLOSED' && loserAfterAward.bids.bid.status === 'SUBMITTED', loserAfterAward);
  const loserText = JSON.stringify(loserAfterAward);
  check('losing vendor gets no award fields, winner name or PO reference', !/AWARDED|REJECTED|awarded|purchaseOrder|invitedVendors|requisitions|updatedAt|sourcePr/.test(loserText) && !loserText.includes(po.poNumber) && !loserText.includes(String(po.vendor)), loserText);
  const rfqIdsWithStatus = async (token: string, status: string) =>
    ((await call('GET', `/sourcing/rfqs?status=${status}`, token)).body as { _id: string }[]).map((r) => r._id);
  check('status filter does not reveal the award to a losing vendor', !(await rfqIdsWithStatus(t.vendor2, 'AWARDED')).includes(rfq._id) && (await rfqIdsWithStatus(t.vendor2, 'CLOSED')).includes(rfq._id));
  check('losing vendor cannot open the PO', (await call('GET', `/purchase-orders/${po._id}`, t.vendor2)).status === 404);
  const winnerAfterAward = await vendorRfqRead(t.vendor1);
  check('winning vendor sees the award and their bid as awarded', winnerAfterAward.row.status === 'AWARDED' && winnerAfterAward.detail.status === 'AWARDED' && !!winnerAfterAward.row.awardedAt && winnerAfterAward.bids.bid.status === 'AWARDED', winnerAfterAward);
  check('status filter finds the award for the winning vendor', (await rfqIdsWithStatus(t.vendor1, 'AWARDED')).includes(rfq._id));
  check('winning vendor gets no PO reference before it is issued', !winnerAfterAward.row.purchaseOrder && !winnerAfterAward.detail.purchaseOrder, winnerAfterAward.row);
  check('winning vendor does not see the award justification', !JSON.stringify(winnerAfterAward).includes(why));
  for (const [path, label] of [['/sourcing/dashboard', 'bidding dashboard'], ['/audit/awards', 'award log'], ['/requisitions', 'requisitions'], ['/vendors', 'vendor list']]) {
    check(`vendor is refused the ${label}`, (await call('GET', path, t.vendor2)).status === 403);
  }
  check('vendor cannot create a PO from a bid', (await call('POST', `/purchase-orders/from-bid/${bid1.body._id}`, t.vendor2, { taxRate: 18 })).status === 403);
  check('a second PO for the bid is refused', (await call('POST', `/purchase-orders/from-bid/${bid1.body._id}`, t.procurement, { taxRate: 18 })).status === 409);
  let secondPoRejected = false;
  try {
    await PurchaseOrder.create({ poNumber: 'PO-DUPLICATE', rfq: rfq._id, bid: bid1.body._id, vendor: po.vendor, department: po.department, createdBy: po.createdBy });
  } catch (err) {
    secondPoRejected = (err as { code?: number }).code === 11000;
  }
  check('database index rejects a second live PO for a bid', secondPoRejected);
  check('PO value picks the DoA chain', po.approvals.map((a: { role: string }) => a.role).join() === 'PROCUREMENT,HOD', po.approvals);
  const inApprovalQueue = async (who: string) =>
    ((await call('GET', '/purchase-orders?pendingMyApproval=true', t[who])).body as { _id: string }[]).some((p) => p._id === po._id);
  // Phase 23: the Procurement level is taken at vendor selection; the HOD level above Procurement's authority stays.
  check('Procurement level is auto-approved by the user who selected the vendor', po.approvals[0].status === 'APPROVED' && po.approvals[0].actedBy === po.createdBy && /Auto-approved/.test(po.approvals[0].remarks), po.approvals);
  check('a PO above Procurement authority waits for the HOD', po.status === 'PENDING_APPROVAL' && po.approvals[1].status === 'PENDING', po);
  check('procurement queue has nothing left to approve on it', !(await inApprovalQueue('procurement')));
  check('HOD queue has the PO at once', await inApprovalQueue('hod.it'));
  const poTrack = (await call('GET', `/requisitions/${pr._id}/journey`, t['hod.it'])).body;
  const poStep = poTrack.steps.find((s: { label: string }) => s.label === 'PO generated');
  check('journey shows one PO generated step, waiting on the HOD', !!poStep && poStep.state === 'current' && /HOD/.test(poStep.status) && poTrack.yourAction === true, poTrack.steps);
  check('journey has no separate PO approval, PO issued or acknowledgement steps', !poTrack.steps.some((s: { label: string }) => ['PO approval', 'PO issued', 'Vendor acknowledgement', 'Acknowledge PO'].includes(s.label)), poTrack.steps);
  check('PO creator still cannot approve the HOD level', (await call('POST', `/purchase-orders/${po._id}/approve`, t.procurement, {})).status === 403);
  check('auditor cannot approve a PO', (await call('POST', `/purchase-orders/${po._id}/approve`, t.auditor, {})).status === 403);
  check('other department HOD cannot see or approve the PO', (await call('POST', `/purchase-orders/${po._id}/approve`, t['hod.ops'], {})).status === 404);
  const hodPoApproval = await call('POST', `/purchase-orders/${po._id}/approve`, t['hod.it'], {});
  check('the final HOD approval issues the PO automatically', hodPoApproval.status === 200 && hodPoApproval.body.status === 'ISSUED' && !!hodPoApproval.body.issuedAt, hodPoApproval.body);
  check('the old issue step is not needed', (await call('POST', `/purchase-orders/${po._id}/issue`, t.procurement)).status === 422);
  const afterPoTrack = (await call('GET', `/requisitions/${pr._id}/journey`, t.admin)).body;
  check('after the PO, the vendor invoice comes first', afterPoTrack.steps.find((s: { state: string }) => s.state === 'current')?.label === 'Invoice', afterPoTrack.steps);
  const pathLabels = (afterPoTrack.steps as { label: string }[]).map((s) => s.label);
  check('the path runs PO, vendor invoice, GRN, then the Finance match', pathLabels.indexOf('PO generated') < pathLabels.indexOf('Invoice') && pathLabels.indexOf('Invoice') < pathLabels.indexOf('Goods receipt & inspection') && pathLabels.indexOf('Goods receipt & inspection') < pathLabels.indexOf('Invoice verification & 3-way match'), pathLabels);
  const winnerAfterIssue = await vendorRfqRead(t.vendor1);
  check('winning vendor gets the PO reference once issued', winnerAfterIssue.row.purchaseOrder?.poNumber === po.poNumber && winnerAfterIssue.detail.purchaseOrder?.poNumber === po.poNumber, winnerAfterIssue.row);
  check('losing vendor still reads the same after the PO is issued', JSON.stringify(await vendorRfqRead(t.vendor2)) === JSON.stringify(loserBeforeAward));
  const poItemId = po.items[0]._id;

  // ---- Vendor-specific invoice dropdown --------------------------------------------------
  const invoiceable = async (who: string) => {
    const res = await call('GET', '/purchase-orders/invoiceable', t[who]);
    return { status: res.status, ids: (res.body as { _id: string; vendor: { _id: string } }[]).map((p) => p._id), rows: res.body as { vendor: { _id: string } }[] };
  };
  const earlyInvoice = { purchaseOrderId: po._id, invoiceNumber: 'EARLY-1', invoiceDate: new Date().toISOString(), claimedTotal: 566400, items: [{ poItemId, quantity: 10, unitPrice: 48000, taxRate: 18 }] };
  check('Finance can key an invoice for an issued PO', (await invoiceable('finance')).ids.includes(po._id));
  check('vendor sees the issued PO', await listedFor('vendor1'));
  check('there is no acknowledgement step any more', (await call('POST', `/purchase-orders/${po._id}/acknowledge`, t.vendor1)).status === 404);
  check('an issued PO is in the winning vendor dropdown at once', (await invoiceable('vendor1')).ids.includes(po._id));
  check('another vendor dropdown never shows it', !(await invoiceable('vendor2')).ids.includes(po._id));
  const vendor1Id = (await call('GET', '/auth/me', t.vendor1)).body.vendor._id;
  check('vendor dropdown holds only their own POs', (await invoiceable('vendor1')).rows.every((p) => p.vendor._id === vendor1Id));
  check('a new vendor dropdown is empty', (await call('GET', '/purchase-orders/invoiceable', newVendor.body.token)).body.length === 0);
  check('another vendor cannot read the PO', (await call('GET', `/purchase-orders/${po._id}`, t.vendor2)).status === 404);
  check('another vendor cannot invoice the PO', (await call('POST', '/invoices', t.vendor2, { ...earlyInvoice, invoiceNumber: 'STOLEN-1' })).status === 404);
  check('another vendor cannot see the PO in their list', !(await listedFor('vendor2')));
  check('roles without invoicing are refused the dropdown', (await call('GET', '/purchase-orders/invoiceable', t.store)).status === 403);

  // ---- Stage 3: warehouse GRN -----------------------------------------------------------
  const grnWait = await call('POST', '/invoices', t.vendor1, { ...earlyInvoice, invoiceNumber: 'GRN-WAIT' });
  check('an invoice without boxes on paperwork records 0', grnWait.body.boxesOnPaperwork === 0, grnWait.body.boxesOnPaperwork);
  check('the vendor can invoice before the goods arrive; the match waits for the GRN', grnWait.status === 201 && grnWait.body.status === 'SUBMITTED' && grnWait.body.match.status === 'PENDING' && grnWait.body.match.exceptions.length === 0, grnWait.body);
  await call('POST', `/invoices/${grnWait.body._id}/reject`, t.finance, { reason: 'Test of an early invoice' });
  const grnBody = (over: object) => ({
    purchaseOrderId: po._id, warehouse: 'MAIN-WH', deliveryNoteNumber: 'CH-100', physicalCheck: { boxesExpected: 10, boxesCounted: 10 },
    items: [{ poItemId, receivedQty: 8, acceptedQty: 7, qualityStatus: 'DAMAGED', rejectionReason: 'Cracked screen', shortageReason: 'Balance to follow' }],
    ...over,
  });
  check('GRN needs an invoice / challan number', (await call('POST', '/grn', t.store, grnBody({ deliveryNoteNumber: '' }))).status === 422);
  check('box mismatch needs remarks', (await call('POST', '/grn', t.store, grnBody({ physicalCheck: { boxesExpected: 10, boxesCounted: 8 } }))).status === 422);
  const shortNoReason = await call('POST', '/grn', t.store, grnBody({ items: [{ poItemId, receivedQty: 8, acceptedQty: 8, qualityStatus: 'PASSED' }] }));
  check('shortage needs a reason', shortNoReason.status === 422, shortNoReason.body);
  const noRejectReason = await call('POST', '/grn', t.store, grnBody({ items: [{ poItemId, receivedQty: 10, acceptedQty: 9, qualityStatus: 'DAMAGED' }] }));
  check('rejection needs a reason', noRejectReason.status === 422, noRejectReason.body);
  const grn1 = await call('POST', '/grn', t.store, grnBody({ physicalCheck: { boxesExpected: 10, boxesCounted: 8 }, qcRemarks: '2 cartons missing' }));
  check('partial GRN posts as MW GRN', grn1.status === 201 && grn1.body.grnNumber.startsWith('MW-GRN-'), grn1.body);
  check('GRN records shortage and rejection', grn1.body.items[0].shortageQty === 2 && grn1.body.items[0].rejectedQty === 1 && grn1.body.status === 'PARTIALLY_ACCEPTED', grn1.body.items);
  const grn2 = await call('POST', '/grn', t.store, grnBody({ deliveryNoteNumber: 'CH-101', physicalCheck: { boxesExpected: 3, boxesCounted: 3 }, items: [{ poItemId, receivedQty: 3, acceptedQty: 3, qualityStatus: 'PASSED' }] }));
  check('balance GRN completes receipt', grn2.status === 201, grn2.body);

  // ---- Stage 4: AP 3-way match -----------------------------------------------------------
  const invoice = (number: string, unitPrice: number, quantity = 10) => {
    const taxable = unitPrice * quantity;
    return { purchaseOrderId: po._id, invoiceNumber: number, invoiceDate: new Date().toISOString(), claimedTotal: Math.round(taxable * 1.18 * 100) / 100, items: [{ poItemId, quantity, unitPrice, taxRate: 18 }] };
  };
  const over = await call('POST', '/invoices', t.vendor1, invoice('INV-OVER', 49000));
  check('2.08% over PO price is an exception', over.status === 201 && over.body.status === 'EXCEPTION' && over.body.match.exceptions.some((e: { type: string }) => e.type === 'PRICE_VARIANCE'), over.body.match);
  check('booking an exception is refused', (await call('POST', `/invoices/${over.body._id}/book`, t.finance, { glAccount: '5000' })).status === 422);
  await call('POST', `/invoices/${over.body._id}/reject`, t.finance, { reason: 'Price above PO' });
  const inTol = await call('POST', '/invoices', t.vendor1, invoice('inv-001', 48900));
  check('1.88% over PO price matches automatically', inTol.status === 201 && inTol.body.status === 'MATCHED', inTol.body.match);
  const dup = await call('POST', '/invoices', t.vendor1, invoice('INV-001', 48000));
  check('duplicate invoice number is blocked, ignoring case', dup.status === 409 && /Duplicate invoice/.test(dup.body.message), dup.body);
  const booked = await call('POST', `/invoices/${inTol.body._id}/book`, t.finance, { glAccount: '5000' });
  check('Finance books the liability', booked.status === 200 && booked.body.status === 'BOOKED', booked.body);
  check('PO stays open until paid', (await call('GET', `/purchase-orders/${po._id}`, t.finance)).body.status === 'RECEIVED');
  check('fully billed PO leaves the invoice dropdown', !(await invoiceable('vendor1')).ids.includes(po._id) && !(await invoiceable('finance')).ids.includes(po._id));
  check('unpaid PO is in the active view', (await listedFor('procurement', '?view=active')) && !(await listedFor('procurement', '?view=past')));

  // ---- Stage 5: tax compliance and payment ---------------------------------------------
  check('another role cannot verify tax', (await call('POST', `/treasury/invoices/${inTol.body._id}/verify-tax`, t.store, {})).status === 403);
  check('auditor cannot verify tax', (await call('POST', `/treasury/invoices/${inTol.body._id}/verify-tax`, t.auditor, {})).status === 403);
  const tax = await call('POST', `/treasury/invoices/${inTol.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
  check('Finance verifies tax', tax.status === 200, tax.body);
  check('TDS 194Q is 0.1% of the pre-GST value', tax.body.payment.tdsAmount === 489, tax.body.payment);
  const paymentId = tax.body.payment._id;
  const paidBefore = (await budget()).consumed;
  check('another role cannot release', (await call('POST', `/treasury/payments/${paymentId}/release`, t.store, { mode: 'RTGS' })).status === 403);
  check('auditor cannot release', (await call('POST', `/treasury/payments/${paymentId}/release`, t.auditor, { mode: 'RTGS' })).status === 403);
  const release = await call('POST', `/treasury/payments/${paymentId}/release`, t.finance, { mode: 'RTGS' });
  check('Finance releases what it verified, with a UTR', release.status === 200 && release.body.status === 'RELEASED' && !!release.body.utr, release.body);
  check('payment closes the PO', (await call('GET', `/purchase-orders/${po._id}`, t.finance)).body.status === 'CLOSED');
  check('payment records actual budget use', (await budget()).consumed === paidBefore + 489000);

  // ---- Past POs --------------------------------------------------------------------------
  for (const who of ['procurement', 'finance', 'vendor1', 'auditor']) {
    check(`${who} finds the paid PO in the past view, not active`, (await listedFor(who, '?view=past')) && !(await listedFor(who, '?view=active')));
  }
  check('another vendor past view excludes it', !(await listedFor('vendor2', '?view=past')));
  const pastRow = ((await call('GET', '/purchase-orders?view=past', t.vendor1)).body as any[]).find((p) => p._id === po._id);
  check('past PO shows invoiced and paid totals', pastRow.paidAmount === inTol.body.total && pastRow.invoicedAmount === inTol.body.total, pastRow);
  const vendorSummary = (await call('GET', '/purchase-orders/summary', t.vendor1)).body;
  check('summary counts the vendor history', vendorSummary.past === 1 && vendorSummary.active === 0, vendorSummary);

  // Admin bypasses role checks but not maker-checker.
  const pr2 = (await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Mouse', priority: 'LOW', items: [{ description: 'Mouse', quantity: 1, uom: 'EA', estimatedUnitPrice: 1000 }] })).body;
  await call('POST', `/requisitions/${pr2._id}/submit`, t.requester);
  await call('POST', `/requisitions/${pr2._id}/approve`, t['hod.it'], {});
  const rfq2 = (await call('POST', '/sourcing/rfqs', t.procurement, { title: 'Mouse RFQ', requisitionIds: [pr2._id], invitedVendorIds: [], closeAt: new Date(Date.now() + 3_600_000).toISOString() })).body;
  await call('POST', `/sourcing/rfqs/${rfq2._id}/publish`, t.procurement);
  const bid3 = (await call('POST', `/sourcing/rfqs/${rfq2._id}/bids`, t.vendor2, { items: [{ rfqItemId: rfq2.items[0]._id, unitPrice: 900 }], deliveryDays: 2 })).body;
  await call('POST', `/sourcing/rfqs/${rfq2._id}/close`, t.procurement);
  const rfqStatus = async () => (await call('GET', `/sourcing/rfqs/${rfq2._id}`, t.procurement)).body.status;
  const vendor2Id = (await call('GET', '/auth/me', t.vendor2)).body.vendor._id;
  await call('POST', `/vendors/${vendor2Id}/suspend`, t.procurement);
  const suspendedAward = await call('POST', `/sourcing/rfqs/${rfq2._id}/award`, t.procurement, { bidId: bid3._id });
  check('suspended vendor cannot be awarded', suspendedAward.status === 422 && (await rfqStatus()) === 'CLOSED', suspendedAward.body);
  await call('POST', `/vendors/${vendor2Id}/approve`, t.procurement);

  const rules = (await call('GET', '/admin/doa-rules', t.admin)).body as { _id: string }[];
  for (const r of rules) await call('PATCH', `/admin/doa-rules/${r._id}`, t.admin, { isActive: false });
  const noRule = await call('POST', `/sourcing/rfqs/${rfq2._id}/award`, t.procurement, { bidId: bid3._id });
  check('award is refused with no DoA rule, changing nothing', noRule.status === 422 && /Delegation of Authority/.test(noRule.body.message) && (await rfqStatus()) === 'CLOSED', noRule.body);
  for (const r of rules) await call('PATCH', `/admin/doa-rules/${r._id}`, t.admin, { isActive: true });
  check('award with an invalid GST rate is refused', (await call('POST', `/sourcing/rfqs/${rfq2._id}/award`, t.procurement, { bidId: bid3._id, taxRate: 7 })).status === 422);

  const raceAwards = await Promise.all(
    [1, 2, 3].map(() => call('POST', `/sourcing/rfqs/${rfq2._id}/award`, t.procurement, { bidId: bid3._id })),
  );
  const winners = raceAwards.filter((r) => r.status === 200);
  check('simultaneous awards: exactly one succeeds', winners.length === 1, raceAwards.map((r) => r.status));
  check('L1 award needs no justification', !!winners[0]?.body.po);
  const po2 = winners[0].body.po;
  const po2Copies = ((await call('GET', '/purchase-orders', t.procurement)).body as { rfq: { _id: string } }[]).filter((p) => p.rfq._id === rfq2._id);
  check('simultaneous awards leave one PO', po2Copies.length === 1, po2Copies.length);
  check('a PO within Procurement authority is approved and issued at vendor selection', po2.status === 'ISSUED' && !!po2.issuedAt && po2.approvals.every((a: { status: string }) => a.status === 'APPROVED'), po2);
  await call('POST', '/grn', t.store, { purchaseOrderId: po2._id, warehouse: 'MAIN-WH', deliveryNoteNumber: 'CH-200', physicalCheck: { boxesExpected: 1, boxesCounted: 1 }, items: [{ poItemId: po2.items[0]._id, receivedQty: 1, acceptedQty: 1, qualityStatus: 'PASSED' }] });
  const inv2 = (await call('POST', '/invoices', t.vendor2, { purchaseOrderId: po2._id, invoiceNumber: 'V2-1', invoiceDate: new Date().toISOString(), claimedTotal: 1062, items: [{ poItemId: po2.items[0]._id, quantity: 1, unitPrice: 900, taxRate: 18 }] })).body;
  check('second invoice matches', inv2.status === 'MATCHED', inv2.match);
  await call('POST', `/invoices/${inv2._id}/book`, t.finance, { glAccount: '5000' });
  const adminTax = await call('POST', `/treasury/invoices/${inv2._id}/verify-tax`, t.admin, {});
  check('admin can verify tax', adminTax.status === 200, adminTax.body);
  const adminRelease = await call('POST', `/treasury/payments/${adminTax.body.payment._id}/release`, t.admin, { mode: 'NEFT' });
  check('admin can release as well', adminRelease.status === 200, adminRelease.body);

  // A PO cancelled after issue stays in the vendor's history.
  const pr3 = (await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Keyboard', priority: 'LOW', items: [{ description: 'Keyboard', quantity: 1, uom: 'EA', estimatedUnitPrice: 2000 }] })).body;
  await call('POST', `/requisitions/${pr3._id}/submit`, t.requester);
  await call('POST', `/requisitions/${pr3._id}/approve`, t['hod.it'], {});
  const rfq3 = (await call('POST', '/sourcing/rfqs', t.procurement, { title: 'Keyboard RFQ', requisitionIds: [pr3._id], invitedVendorIds: [], closeAt: new Date(Date.now() + 3_600_000).toISOString() })).body;
  await call('POST', `/sourcing/rfqs/${rfq3._id}/publish`, t.procurement);
  const bid4 = (await call('POST', `/sourcing/rfqs/${rfq3._id}/bids`, t.vendor2, { items: [{ rfqItemId: rfq3.items[0]._id, unitPrice: 1500 }], deliveryDays: 2 })).body;
  await call('POST', `/sourcing/rfqs/${rfq3._id}/close`, t.procurement);
  const po3 = (await call('POST', `/sourcing/rfqs/${rfq3._id}/award`, t.procurement, { bidId: bid4._id })).body.po;
  await call('POST', `/purchase-orders/${po3._id}/cancel`, t.procurement, { reason: 'Requirement withdrawn' });
  const vendorPast = (await call('GET', '/purchase-orders?view=past', t.vendor2)).body as { _id: string; status: string }[];
  check('PO cancelled after issue stays in vendor history', vendorPast.some((p) => p._id === po3._id && p.status === 'CANCELLED'), vendorPast);
  check('cancelled PO leaves the vendor dropdown', !(await invoiceable('vendor2')).ids.includes(po3._id));

  // ---- Audit trail -----------------------------------------------------------------------
  await new Promise((resolve) => setTimeout(resolve, 300)); // audit entries are written after the response
  const activity = (await call('GET', '/audit/activity', t.auditor)).body as any[];
  check('audit trail records approvals with the document number', activity.some((l) => l.action === 'approve' && l.docRef === po.poNumber && l.actorRole === 'HOD'), activity.slice(0, 3));
  check('audit trail records refused attempts', activity.some((l) => l.actorRole === 'AUDITOR' && !l.success && l.statusCode === 403));
  check('audit trail keeps the award justification', activity.some((l) => l.remarks === why));
  check('audit trail records failed logins by email', activity.some((l) => l.module === 'auth' && !l.success && l.actorEmail === 'finance@p2p.local'));
  check('audit trail never stores a password', !JSON.stringify(activity).includes(PASSWORD));
  check('audit trail has no write route', (await call('POST', '/audit/activity', t.admin, {})).status === 404);
  const awards = (await call('GET', '/audit/awards', t.auditor)).body as any[];
  check('award log shows non-L1 rank and justification', awards.some((a) => a.awardedBid.rank === 2 && a.awardJustification === why), awards);
  const matching = (await call('GET', '/audit/matching', t.auditor)).body as any[];
  check('match log keeps exception details', matching.some((m) => m.match.exceptions.some((e: { type: string }) => e.type === 'PRICE_VARIANCE')));
  const compliance = (await call('GET', '/audit/compliance', t.auditor)).body;
  const paid = compliance.payments.find((p: { _id: string }) => p._id === paymentId);
  check('compliance shows who verified and released', paid.verifiedBy.name === 'Farhan Finance' && paid.releasedBy.name === 'Farhan Finance', paid);

  // ---- Hospital go-live: helpers ---------------------------------------------------------
  const closeAt = () => new Date(Date.now() + 3_600_000).toISOString();
  const raisePr = async (title: string, itemType: string, quantity: number, unitPrice: number, extra: object = {}) => {
    const created = await call('POST', '/requisitions', t.requester, { department: it._id, title, priority: 'HIGH', items: [{ description: title, quantity, uom: 'EA', estimatedUnitPrice: unitPrice, itemType }], ...extra });
    if (created.status !== 201) throw new Error(`PR failed: ${JSON.stringify(created.body)}`);
    await call('POST', `/requisitions/${created.body._id}/submit`, t.requester);
    return created.body;
  };
  const approvedPr = async (title: string, itemType: string, quantity: number, unitPrice: number) => {
    const pr = await raisePr(title, itemType, quantity, unitPrice);
    const first = await call('POST', `/requisitions/${pr._id}/approve`, t['hod.it'], {});
    if (first.body.status === 'SUBMITTED') await call('POST', `/requisitions/${pr._id}/approve`, t.finance, {});
    return pr;
  };
  const publishedRfq = async (title: string, prId: string, extra: object = {}) => {
    const res = await call('POST', '/sourcing/rfqs', t.procurement, { title, requisitionIds: [prId], invitedVendorIds: [], closeAt: closeAt(), ...extra });
    if (res.status !== 201) throw new Error(`RFQ failed: ${JSON.stringify(res.body)}`);
    await call('POST', `/sourcing/rfqs/${res.body._id}/publish`, t.procurement);
    return res.body;
  };
  const placeBid = (rfq: any, who: string, unitPrice: number, taxRate?: number) =>
    call('POST', `/sourcing/rfqs/${rfq._id}/bids`, t[who], { items: [{ rfqItemId: rfq.items[0]._id, unitPrice, ...(taxRate === undefined ? {} : { taxRate }) }], deliveryDays: 3 });
  /** Takes any approval level still pending above Procurement's authority; the last one issues the PO. */
  const approveAndIssue = async (po: any) => {
    const approver: Record<string, string> = { HOD: 'hod.it', FINANCE: 'finance' };
    for (const step of po.approvals.filter((a: { status: string }) => a.status === 'PENDING')) {
      await call('POST', `/purchase-orders/${po._id}/approve`, t[approver[step.role]], {});
    }
  };
  /** A PO issued to vendor1, from a fresh single-line requisition. */
  const acceptedPo = async (title: string, itemType: string, quantity: number, unitPrice: number) => {
    const pr = await approvedPr(title, itemType, quantity, unitPrice);
    const rfq = await publishedRfq(`${title} RFQ`, pr._id);
    const quoted = await placeBid(rfq, 'vendor1', unitPrice);
    await call('POST', `/sourcing/rfqs/${rfq._id}/close`, t.procurement);
    const awarded = await call('POST', `/sourcing/rfqs/${rfq._id}/award`, t.procurement, { bidId: quoted.body._id });
    if (!awarded.body.po) throw new Error(`Award failed: ${JSON.stringify(awarded.body)}`);
    await approveAndIssue(awarded.body.po);
    return { po: awarded.body.po, pr, rfq, bid: quoted.body };
  };
  const grnFor = (po: any, line: object, deliveryNoteNumber = 'CH-GL') => ({
    purchaseOrderId: po._id, warehouse: 'PHARMACY', deliveryNoteNumber, physicalCheck: { boxesExpected: 1, boxesCounted: 1 }, items: [{ poItemId: po.items[0]._id, qualityStatus: 'PASSED', ...line }],
  });
  const billOf = (po: any, number: string, quantity: number, unitPrice = po.items[0].unitPrice, taxRate = po.items[0].taxRate) => ({
    purchaseOrderId: po._id, invoiceNumber: number, invoiceDate: new Date().toISOString(), claimedTotal: Math.round(quantity * unitPrice * (1 + taxRate / 100) * 100) / 100, items: [{ poItemId: po.items[0]._id, quantity, unitPrice, taxRate }],
  });
  const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

  // ---- Batch, expiry, serials, QC and quarantine ------------------------------------------
  const drug = await acceptedPo('Saline drip', 'BATCH', 10, 100);
  check('item type reaches the PO', drug.po.items[0].itemType === 'BATCH', drug.po.items[0]);
  const noBatch = await call('POST', '/grn', t.store, grnFor(drug.po, { receivedQty: 10, acceptedQty: 10 }));
  check('batch item needs a batch and expiry', noBatch.status === 422 && /batch number/.test(noBatch.body.message), noBatch.body);
  const expired = await call('POST', '/grn', t.store, grnFor(drug.po, { receivedQty: 10, acceptedQty: 10, batchNumber: 'B-OLD', expiryDate: days(-1) }));
  check('expired goods are refused at receipt', expired.status === 422 && /expired/.test(expired.body.message), expired.body);
  const rejectedExpired = await call('POST', '/grn', t.store, grnFor(drug.po, { receivedQty: 2, acceptedQty: 0, qualityStatus: 'QUALITY_FAILED', rejectionReason: 'Expired on arrival', shortageReason: 'Balance to follow', batchNumber: 'B-OLD', expiryDate: days(-1) }));
  check('expired goods can still be recorded as rejected', rejectedExpired.status === 201 && rejectedExpired.body.status === 'REJECTED', rejectedExpired.body);
  const vendorEarly = await call('POST', '/invoices', t.vendor1, billOf(drug.po, 'GL-EARLY', 8));
  check('a vendor bills before receipt and the match waits', vendorEarly.status === 201 && vendorEarly.body.status === 'SUBMITTED' && vendorEarly.body.match.status === 'PENDING', vendorEarly.body);
  await call('POST', `/invoices/${vendorEarly.body._id}/reject`, t.finance, { reason: 'Test of an early invoice' });
  const earlyAp = await call('POST', '/invoices', t.finance, billOf(drug.po, 'GL-EARLY-AP', 8));
  check('an invoice Finance keys early waits for the goods too', earlyAp.status === 201 && earlyAp.body.status === 'SUBMITTED' && earlyAp.body.match.status === 'PENDING', earlyAp.body.match);
  await call('POST', `/invoices/${earlyAp.body._id}/reject`, t.finance, { reason: 'Keyed too early' });
  const drugGrn = await call('POST', '/grn', t.store, grnFor(drug.po, { receivedQty: 8, acceptedQty: 6, qualityStatus: 'QUALITY_FAILED', rejectionReason: '2 units leaking', batchNumber: 'B-100', expiryDate: days(30), shortageReason: 'Balance to follow' }));
  check('GRN stores batch, expiry and the quality result', drugGrn.status === 201 && drugGrn.body.items[0].batchNumber === 'B-100' && !!drugGrn.body.items[0].expiryDate && drugGrn.body.items[0].rejectedQty === 2, drugGrn.body);
  const salineStock = async () => ((await call('GET', '/grn/inventory', t.store)).body as any[]).find((i) => i.description === 'Saline drip');
  const stockAfterGrn = await salineStock();
  check('what the Store accepts enters stock at once, with its batch', stockAfterGrn?.quantity === 6 && stockAfterGrn.batches[0].batchNumber === 'B-100', stockAfterGrn);
  const drugAfterGrn = (await call('GET', `/purchase-orders/${drug.po._id}`, t.procurement)).body;
  check('rejected goods stay open on the PO', drugAfterGrn.items[0].receivedQty === 6 && drugAfterGrn.status === 'PARTIALLY_RECEIVED', drugAfterGrn.items[0]);
  const nearExpiry = (await call('GET', '/grn/inventory/near-expiry', t.store)).body;
  check('near-expiry report lists the batch', nearExpiry.rows.some((r: any) => r.batchNumber === 'B-100' && r.quantity === 6 && r.daysLeft <= 30 && !r.expired), nearExpiry);
  check('near-expiry window can be narrowed', !(await call('GET', '/grn/inventory/near-expiry?days=5', t.store)).body.rows.some((r: any) => r.batchNumber === 'B-100'));
  const invoiceableDrug = ((await call('GET', '/purchase-orders/invoiceable', t.vendor1)).body as any[]).find((p) => p._id === drug.po._id);
  check('invoice dropdown shows the quantity accepted', invoiceableDrug.items[0].clearedQty === 6, invoiceableDrug.items[0]);
  const overQc = await call('POST', '/invoices', t.vendor1, billOf(drug.po, 'GL-OVERQC', 7));
  check('billing beyond what was accepted waits for the rest of the goods', overQc.body.status === 'SUBMITTED' && overQc.body.match.status === 'PENDING', overQc.body.match);
  await call('POST', `/invoices/${overQc.body._id}/reject`, t.finance, { reason: 'Over the accepted quantity' });
  check('a second delivery can be rejected in full', (await call('POST', '/grn', t.store, grnFor(drug.po, { receivedQty: 4, acceptedQty: 0, qualityStatus: 'DAMAGED', rejectionReason: 'Crushed', batchNumber: 'B-101', expiryDate: days(10) }, 'CH-GL2'))).status === 201);

  const device = await acceptedPo('Pulse oximeter', 'SERIAL', 2, 500);
  check('a serialised item needs one serial per unit', (await call('POST', '/grn', t.store, grnFor(device.po, { receivedQty: 2, acceptedQty: 2, serialNumbers: ['S1'] }))).status === 422);
  check('serials must be unique', (await call('POST', '/grn', t.store, grnFor(device.po, { receivedQty: 2, acceptedQty: 2, serialNumbers: ['S1', 'S1'] }))).status === 422);
  const deviceGrn = await call('POST', '/grn', t.store, grnFor(device.po, { receivedQty: 1, acceptedQty: 1, serialNumbers: ['S1'], shortageReason: 'One to follow' }));
  check('serial is stored', deviceGrn.status === 201 && deviceGrn.body.items[0].serialNumbers[0] === 'S1', deviceGrn.body);
  check('a serial cannot be received twice on a PO', (await call('POST', '/grn', t.store, grnFor(device.po, { receivedQty: 1, acceptedQty: 1, serialNumbers: ['S1'] }, 'CH-GL3'))).status === 409);

  // ---- Returns ------------------------------------------------------------------------------
  const drugGrnLine = drugGrn.body.items[0]._id;
  const tooMany = await call('POST', `/grn/${drugGrn.body._id}/returns`, t.store, { grnLineId: drugGrnLine, quantity: 3, reason: 'Leaking', resolution: 'CREDIT' });
  check('cannot return more than was rejected', tooMany.status === 422, tooMany.body);
  check('only the store raises returns', (await call('POST', `/grn/${drugGrn.body._id}/returns`, t.vendor1, { grnLineId: drugGrnLine, quantity: 1, reason: 'Leaking', resolution: 'CREDIT' })).status === 403);
  const returned = await call('POST', `/grn/${drugGrn.body._id}/returns`, t.store, { grnLineId: drugGrnLine, quantity: 2, reason: 'Leaking', resolution: 'CREDIT' });
  check('rejected goods can be returned', returned.status === 201 && returned.body.status === 'RAISED', returned.body);
  check('a line cannot be returned twice', (await call('POST', `/grn/${drugGrn.body._id}/returns`, t.store, { grnLineId: drugGrnLine, quantity: 1, reason: 'Again', resolution: 'CREDIT' })).status === 422);
  const dispatched = await call('POST', `/grn/returns/${returned.body._id}/dispatch`, t.store, { carrierReference: 'LR-55' });
  check('return is dispatched', dispatched.status === 200 && dispatched.body.status === 'DISPATCHED', dispatched.body);
  check('dispatch only happens once', (await call('POST', `/grn/returns/${returned.body._id}/dispatch`, t.store, { carrierReference: 'LR-56' })).status === 422);
  check('vendor sees their return', ((await call('GET', '/grn/returns', t.vendor1)).body as any[]).some((r) => r._id === returned.body._id));
  check('another vendor does not', !((await call('GET', '/grn/returns', t.vendor2)).body as any[]).some((r) => r._id === returned.body._id));

  // ---- Debit and credit notes ------------------------------------------------------------------
  const committedNow = async () => (await budget()).committed;
  check('short-close has been removed', (await call('POST', `/purchase-orders/${drug.po._id}/short-close`, t.procurement, { reason: 'Vendor cannot supply the rest' })).status === 404);
  const drugInvoice = await call('POST', '/invoices', t.vendor1, billOf(drug.po, 'GL-DRUG', 6));
  check('billing what QC released matches', drugInvoice.body.status === 'MATCHED', drugInvoice.body.match);
  const debit = await call('POST', `/invoices/${drugInvoice.body._id}/debit-notes`, t.finance, { taxableAmount: 100, gstAmount: 18, reason: 'Short-dated stock', returnNoteId: returned.body._id });
  check('Finance raises a debit note', debit.status === 201 && debit.body.adjustments[0].type === 'DEBIT' && debit.body.adjustments[0].total === 118, debit.body.adjustments);
  const credit = await call('POST', `/invoices/${drugInvoice.body._id}/credit-notes`, t.finance, { taxableAmount: 50, gstAmount: 9, reason: 'Vendor credit', vendorReference: 'VCN-9' });
  check('Finance records a credit note', credit.status === 201 && credit.body.adjustments[1].type === 'CREDIT', credit.body.adjustments);
  check('notes cannot cover the whole invoice', (await call('POST', `/invoices/${drugInvoice.body._id}/debit-notes`, t.finance, { taxableAmount: 10000, reason: 'Too much' })).status === 422);
  check('a vendor cannot raise a debit note', (await call('POST', `/invoices/${drugInvoice.body._id}/debit-notes`, t.vendor1, { taxableAmount: 1, reason: 'Nope' })).status === 403);
  await call('POST', `/invoices/${drugInvoice.body._id}/book`, t.finance, { glAccount: '5000' });
  const drugTax = await call('POST', `/treasury/invoices/${drugInvoice.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
  check('notes reduce the payment and its TDS base', drugTax.status === 200 && drugTax.body.payment.grossAmount === 531 && drugTax.body.payment.adjustmentTotal === 177 && drugTax.body.payment.tdsAmount === 0.45 && drugTax.body.payment.netAmount === 530.55, drugTax.body.payment);
  check('no note after tax verification', (await call('POST', `/invoices/${drugInvoice.body._id}/debit-notes`, t.finance, { taxableAmount: 1, reason: 'Too late' })).status === 422);
  const consumedBefore = (await budget()).consumed;
  await call('POST', `/treasury/payments/${drugTax.body.payment._id}/release`, t.finance, { mode: 'NEFT' });
  check('budget actuals exclude the notes', (await budget()).consumed === consumedBefore + 450);

  // ---- Exception decisions ------------------------------------------------------------------
  const pricey = await acceptedPo('Gauze roll', 'GOODS', 5, 200);
  await call('POST', '/grn', t.store, grnFor(pricey.po, { receivedQty: 5, acceptedQty: 5 }));
  const priceyInvoice = await call('POST', '/invoices', t.vendor1, billOf(pricey.po, 'GL-PRICE', 5, 230));
  check('a price variance is an exception', priceyInvoice.body.status === 'EXCEPTION', priceyInvoice.body.match);
  const priceyListed = ((await call('GET', '/invoices', t.finance)).body as any[]).find((i) => i._id === priceyInvoice.body._id);
  check('an exception shows it is waiting on Finance', priceyListed.pendingAt.role === 'FINANCE' && /Farhan/.test(priceyListed.pendingAt.label), priceyListed.pendingAt);
  check('another role cannot accept an exception', (await call('POST', `/invoices/${priceyInvoice.body._id}/exception-decision`, t.store, { decision: 'ACCEPT', reason: 'Looks fine to me' })).status === 403);
  check('accepting needs a real reason', (await call('POST', `/invoices/${priceyInvoice.body._id}/exception-decision`, t.finance, { decision: 'ACCEPT', reason: 'ok' })).status === 422);
  const accepted = await call('POST', `/invoices/${priceyInvoice.body._id}/exception-decision`, t.finance, { decision: 'ACCEPT', reason: 'Vendor passed on a freight surcharge' });
  check('Finance accepts a price variance and the invoice moves on', accepted.status === 200 && accepted.body.status === 'MATCHED' && accepted.body.exceptionDecision.exceptionTypes.includes('PRICE_VARIANCE'), accepted.body);
  check('an accepted invoice can be booked', (await call('POST', `/invoices/${priceyInvoice.body._id}/book`, t.finance, { glAccount: '5000' })).status === 200);
  // Billing again for goods already received and billed is a real exception, never overridable.
  const syringes = (await acceptedPo('Syringe box', 'GOODS', 2, 100)).po;
  await call('POST', '/grn', t.store, grnFor(syringes, { receivedQty: 2, acceptedQty: 2 }));
  const firstBill = await call('POST', '/invoices', t.finance, billOf(syringes, 'GL-QTY-A', 2));
  await call('POST', `/invoices/${firstBill.body._id}/book`, t.finance, { glAccount: '5000' });
  const qtyException = await call('POST', '/invoices', t.finance, billOf(syringes, 'GL-QTY', 1));
  check('Finance can never accept billing for goods not received', qtyException.body.status === 'EXCEPTION' && qtyException.body.match.exceptions.some((e: any) => e.type === 'QTY_EXCEEDS_RECEIVED') && (await call('POST', `/invoices/${qtyException.body._id}/exception-decision`, t.finance, { decision: 'ACCEPT', reason: 'Please let this one through' })).status === 422, qtyException.body.match);
  const refused = await call('POST', `/invoices/${qtyException.body._id}/exception-decision`, t.finance, { decision: 'REJECT', reason: 'No goods have arrived yet' });
  check('Finance can reject an exception', refused.status === 200 && refused.body.status === 'REJECTED', refused.body);

  // ---- Direct selection: no envelopes, no technical gate --------------------------------------
  const techPr = await approvedPr('MRI contrast', 'BATCH', 10, 1000);
  // A flag left over from the old two-envelope form is ignored: prices are never sealed.
  const techRfq = await publishedRfq('MRI contrast tender', techPr._id, { technicalEvaluation: true });
  check('an RFQ has no two-envelope setting', !/technicalEvaluation|financialsOpened/.test(JSON.stringify(techRfq)), techRfq);
  const cheapBid = await placeBid(techRfq, 'vendor2', 800, 12);
  const dearBid = await placeBid(techRfq, 'vendor1', 900);
  check('a vendor quotes GST: actual + tax = total', cheapBid.body.totalAmount === 8000 && cheapBid.body.taxAmount === 960 && cheapBid.body.grandTotal === 8960, cheapBid.body);
  check('an invalid GST rate is refused on a bid', (await placeBid(techRfq, 'vendor1', 900, 7)).status === 422);
  const liveSheet = (await call('GET', `/sourcing/rfqs/${techRfq._id}/bids`, t.procurement)).body as any[];
  const liveCheap = liveSheet.find((b) => b._id === cheapBid.body._id);
  const liveDear = liveSheet.find((b) => b._id === dearBid.body._id);
  check('Procurement sees every bid and its prices while bidding is still open', liveSheet.length === 2 && liveCheap.totalAmount === 8000 && liveCheap.grandTotal === 8960 && liveCheap.items[0].unitPrice === 800 && liveDear.items[0].unitPrice === 900 && liveCheap.items[0].description === 'MRI contrast', liveSheet);
  check('bids are ranked at once, lowest price first', liveCheap.rank === 1 && liveDear.rank === 2, liveSheet.map((b) => [b.vendor.companyName, b.rank]));
  check('no sealed or technical fields remain on a bid', !/pricesSealed|technicalStatus|technicalRemarks/.test(JSON.stringify(liveSheet)));
  const liveDashboard = ((await call('GET', '/sourcing/dashboard', t.procurement)).body.rfqs as any[]).find((r) => r.rfqId === techRfq._id);
  check('the dashboard shows the lowest quote and ranking while bidding is open', liveDashboard.lowestBid === 8000 && liveDashboard.rankings.length === 2 && liveDashboard.pricesSealed === undefined, liveDashboard);
  check('the technical review endpoint is gone', (await call('PATCH', `/sourcing/bids/${cheapBid.body._id}/technical-review`, t.procurement, { result: 'QUALIFIED' })).status === 404);
  check('the open-financials endpoint is gone', (await call('POST', `/sourcing/rfqs/${techRfq._id}/open-financials`, t.procurement)).status === 404);
  const ownView = (await call('GET', `/sourcing/rfqs/${techRfq._id}/bids`, t.vendor1)).body;
  check('a vendor still sees only their own bid, never a rival price', ownView.bid._id === dearBid.body._id && !JSON.stringify(ownView).includes('8000') && !JSON.stringify(ownView).includes('Infra Supplies'), ownView);
  check('a vendor cannot read the comparison sheet of another vendor', !Array.isArray(ownView));
  check('selecting a non-L1 vendor still needs a written justification', (await call('POST', `/sourcing/rfqs/${techRfq._id}/award`, t.procurement, { bidId: dearBid.body._id })).status === 422);
  const techAward = await call('POST', `/sourcing/rfqs/${techRfq._id}/award`, t.procurement, { bidId: cheapBid.body._id });
  check('Procurement selects a vendor straight from the bid list, while bidding is open', techAward.status === 200 && techAward.body.rfq.status === 'AWARDED' && !!techAward.body.po, techAward.body);
  check('selecting during bidding closes it at once', new Date(techAward.body.rfq.closeAt).getTime() <= Date.now(), techAward.body.rfq.closeAt);
  check('the selected bid keeps its quoted GST on the PO', techAward.body.po.items[0].taxRate === 12, techAward.body.po.items);
  check('no more bids are taken once a vendor is selected', (await placeBid(techRfq, 'vendor1', 850)).status === 422);
  const loserAfter = (await call('GET', `/sourcing/rfqs/${techRfq._id}/bids`, t.vendor1)).body;
  const loserRfq = (await call('GET', `/sourcing/rfqs/${techRfq._id}`, t.vendor1)).body;
  check('a losing vendor never learns of the award', loserRfq.status === 'CLOSED' && loserAfter.bid.status === 'SUBMITTED' && loserAfter.bid.rank === undefined && !/AWARDED|REJECTED|purchaseOrder|Infra/.test(JSON.stringify([loserAfter, loserRfq])), [loserAfter, loserRfq]);

  // ---- Budget re-check at award --------------------------------------------------------------
  const overPr = await approvedPr('Ward monitors', 'GOODS', 1, 10000);
  const overRfq = await publishedRfq('Ward monitors RFQ', overPr._id);
  const overBid = await placeBid(overRfq, 'vendor1', 12000);
  await call('POST', `/sourcing/rfqs/${overRfq._id}/close`, t.procurement);
  const committedBeforeOver = await committedNow();
  const warned = await call('POST', `/sourcing/rfqs/${overRfq._id}/award`, t.procurement, { bidId: overBid.body._id });
  check('a quote above the estimate needs a reason', warned.status === 409 && warned.body.details.code === 'BUDGET_OVERRUN' && warned.body.details.overrun === 2000 && warned.body.details.estimate === 10000, warned.body);
  check('the warning changes nothing', (await committedNow()) === committedBeforeOver && (await call('GET', `/sourcing/rfqs/${overRfq._id}`, t.procurement)).body.status === 'CLOSED');
  const overAward = await call('POST', `/sourcing/rfqs/${overRfq._id}/award`, t.procurement, { bidId: overBid.body._id, overrunReason: 'Only supplier with stock this quarter' });
  check('with a reason the award goes ahead and commits the difference', overAward.status === 200 && (await committedNow()) === committedBeforeOver + 2000, overAward.body);
  await approveAndIssue(overAward.body.po);
  const overRow = ((await call('GET', '/purchase-orders', t.vendor1)).body as any[]).find((p) => p._id === overAward.body.po._id);
  const overOne = (await call('GET', `/purchase-orders/${overAward.body.po._id}`, t.vendor1)).body;
  check('the vendor never sees the budget variance', overRow.budgetVariance === undefined && overOne.budgetVariance === undefined, [overRow.budgetVariance, overOne.budgetVariance]);
  await call('POST', `/purchase-orders/${overAward.body.po._id}/cancel`, t.procurement, { reason: 'Requirement changed' });
  check('cancelling the PO undoes the extra commitment', (await committedNow()) === committedBeforeOver, await committedNow());

  const hugePr = await approvedPr('Linear accelerator part', 'GOODS', 1, 5000);
  const hugeRfq = await publishedRfq('Linear accelerator RFQ', hugePr._id);
  const hugeBid = await placeBid(hugeRfq, 'vendor1', 6_000_000);
  await call('POST', `/sourcing/rfqs/${hugeRfq._id}/close`, t.procurement);
  const exceeded = await call('POST', `/sourcing/rfqs/${hugeRfq._id}/award`, t.procurement, { bidId: hugeBid.body._id, overrunReason: 'Only supplier in the country' });
  check('a quote beyond the remaining budget is refused even with a reason', exceeded.status === 422 && exceeded.body.details.code === 'BUDGET_EXCEEDED' && exceeded.body.details.shortfall > 0, exceeded.body);
  const escalated = await call('POST', `/sourcing/rfqs/${hugeRfq._id}/budget-escalation`, t.procurement, { bidId: hugeBid.body._id, reason: 'Critical replacement part for radiotherapy' });
  check('Procurement escalates to Finance', escalated.status === 201 && escalated.body.budgetEscalation.status === 'PENDING', escalated.body);
  check('an escalation is raised once', (await call('POST', `/sourcing/rfqs/${hugeRfq._id}/budget-escalation`, t.procurement, { bidId: hugeBid.body._id, reason: 'Critical replacement part again' })).status === 409);
  check('it reaches the Finance queue', ((await call('GET', '/treasury/queue', t.finance)).body.escalations as any[]).some((r) => r._id === hugeRfq._id));
  check('Procurement cannot approve its own escalation', (await call('POST', `/sourcing/rfqs/${hugeRfq._id}/budget-escalation/decision`, t.procurement, { decision: 'APPROVE' })).status === 403);
  const allocatedBefore = (await budget()).allocated;
  const budgetRace = await Promise.all([1, 2, 3].map(() => call('POST', `/sourcing/rfqs/${hugeRfq._id}/budget-escalation/decision`, t.finance, { decision: 'APPROVE' })));
  check('simultaneous escalation approvals raise the budget once', budgetRace.filter((r) => r.status === 200).length === 1 && (await budget()).allocated === allocatedBefore + exceeded.body.details.shortfall, budgetRace.map((r) => r.status));
  const hugeAward = await call('POST', `/sourcing/rfqs/${hugeRfq._id}/award`, t.procurement, { bidId: hugeBid.body._id, overrunReason: 'Only supplier in the country' });
  check('after approval the award fits and goes ahead', hugeAward.status === 200 && (await budget()).allocated === (await budget()).committed, [hugeAward.body.message, await budget()]);
  await call('POST', `/purchase-orders/${hugeAward.body.po._id}/cancel`, t.procurement, { reason: 'Test finished' });

  // ---- Vendor licences -----------------------------------------------------------------------
  const licPr = await approvedPr('Narcotic analgesic', 'BATCH', 1, 1000);
  const licRfq = await publishedRfq('Narcotic analgesic RFQ', licPr._id, { requiredLicences: ['DRUG_LICENCE'] });
  const noLicence = await placeBid(licRfq, 'vendor1', 900);
  check('a required licence blocks the bid', noLicence.status === 403 && /Action locked/.test(noLicence.body.message), noLicence.body);
  check('an already expired document is refused', (await call('POST', '/vendors/me/documents', t.vendor1, { type: 'DRUG_LICENCE', number: 'DL-1', expiryDate: days(-1) })).status === 422);
  check('a vendor cannot pick an unknown licence type', (await call('POST', '/vendors/me/documents', t.vendor1, { type: 'NOPE', number: 'DL-1', expiryDate: days(10) })).status === 422);
  const uploaded = await call('POST', '/vendors/me/documents', t.vendor1, { type: 'DRUG_LICENCE', number: 'DL-1', issuedBy: 'State FDA', expiryDate: days(300) });
  check('a vendor adds a licence, pending verification', uploaded.status === 201 && uploaded.body.documents[0].status === 'PENDING', uploaded.body);
  check('an unverified licence does not unlock the bid', (await placeBid(licRfq, 'vendor1', 900)).status === 403);
  const licenceId = uploaded.body.documents[0]._id;
  const vendorIdOne = uploaded.body._id;
  check('a vendor cannot verify their own licence', (await call('POST', `/vendors/${vendorIdOne}/documents/${licenceId}/verify`, t.vendor1, { decision: 'VERIFIED' })).status === 403);
  check('rejecting a licence needs a reason', (await call('POST', `/vendors/${vendorIdOne}/documents/${licenceId}/verify`, t.procurement, { decision: 'REJECTED' })).status === 422);
  check('Procurement verifies the licence', (await call('POST', `/vendors/${vendorIdOne}/documents/${licenceId}/verify`, t.procurement, { decision: 'VERIFIED' })).status === 200);
  check('verification happens once', (await call('POST', `/vendors/${vendorIdOne}/documents/${licenceId}/verify`, t.procurement, { decision: 'VERIFIED' })).status === 422);
  const licBid = await placeBid(licRfq, 'vendor1', 900);
  check('a verified, current licence unlocks the bid', licBid.status === 201, licBid.body);
  await call('POST', `/sourcing/rfqs/${licRfq._id}/close`, t.procurement);
  const setLicenceExpiry = (when: string) =>
    mongoose.connection.collection('vendors').updateOne({ _id: new mongoose.Types.ObjectId(vendorIdOne), 'documents._id': new mongoose.Types.ObjectId(licenceId) }, { $set: { 'documents.$.expiryDate': new Date(when) } });
  await setLicenceExpiry(days(-1));
  const lapsedAward = await call('POST', `/sourcing/rfqs/${licRfq._id}/award`, t.procurement, { bidId: licBid.body._id });
  check('a licence that lapsed after bidding blocks the award', lapsedAward.status === 422 && /expired/.test(lapsedAward.body.message), lapsedAward.body);
  const anyRfq = await publishedRfq('Any supplier RFQ', (await approvedPr('Bandage', 'GOODS', 1, 100))._id);
  check('any expired licence on file blocks bidding, required or not', (await placeBid(anyRfq, 'vendor1', 90)).status === 403);
  const renewed = await call('POST', '/vendors/me/documents', t.vendor1, { type: 'DRUG_LICENCE', number: 'DL-2', expiryDate: days(400) });
  check('a renewal lifts the expiry block', renewed.status === 201 && (await placeBid(anyRfq, 'vendor1', 90)).status === 201, renewed.body);
  await setLicenceExpiry(days(300));

  // ---- Services and commissioning ----------------------------------------------------------------
  const amc = await acceptedPo('Autoclave service visit', 'SERVICE', 2, 1000);
  check('a service line cannot be goods-received', /service/.test((await call('POST', '/grn', t.store, grnFor(amc.po, { receivedQty: 2, acceptedQty: 2 }))).body.message));
  const svcEarly = await call('POST', '/invoices', t.vendor1, billOf(amc.po, 'GL-SVC0', 1));
  check('a service can be invoiced before sign-off; the match waits', svcEarly.status === 201 && svcEarly.body.status === 'SUBMITTED' && svcEarly.body.match.status === 'PENDING', svcEarly.body);
  await call('POST', `/invoices/${svcEarly.body._id}/reject`, t.finance, { reason: 'Test of an early invoice' });
  const entry = await call('POST', '/service-entries', t.requester, { purchaseOrderId: amc.po._id, poItemId: amc.po.items[0]._id, quantity: 1, completedOn: new Date().toISOString(), remarks: 'First visit done' });
  check('the department records the service', entry.status === 201 && entry.body.type === 'SERVICE' && entry.body.status === 'PENDING', entry.body);
  check('it cannot be signed off beyond what was ordered', (await call('POST', '/service-entries', t.requester, { purchaseOrderId: amc.po._id, poItemId: amc.po.items[0]._id, quantity: 2, completedOn: new Date().toISOString() })).status === 422);
  check('another department HOD cannot accept', (await call('POST', `/service-entries/${entry.body._id}/accept`, t['hod.ops'], {})).status === 403);
  const svcWaiting = await call('POST', '/invoices', t.vendor1, billOf(amc.po, 'GL-SVC1', 1));
  check('a pending sign-off keeps the invoice waiting', svcWaiting.status === 201 && svcWaiting.body.match.status === 'PENDING', svcWaiting.body);
  check('the HOD accepts', (await call('POST', `/service-entries/${entry.body._id}/accept`, t['hod.it'], {})).status === 200);
  check('accepting the sign-off matches the waiting invoice by itself', (await call('GET', `/invoices/${svcWaiting.body._id}`, t.finance)).body.status === 'MATCHED');
  check('it can be accepted once', (await call('POST', `/service-entries/${entry.body._id}/accept`, t['hod.it'], {})).status === 422);
  check('accepted service is billable', (await call('POST', '/invoices', t.vendor1, billOf(amc.po, 'GL-SVC2', 1))).body.status === 'MATCHED');
  check('accepted service counts as received', (await call('GET', `/purchase-orders/${amc.po._id}`, t.procurement)).body.status === 'PARTIALLY_RECEIVED');
  const rejectedEntry = await call('POST', '/service-entries', t['hod.it'], { purchaseOrderId: amc.po._id, poItemId: amc.po.items[0]._id, quantity: 1, completedOn: new Date().toISOString() });
  check('whoever raised a sign-off cannot accept it', (await call('POST', `/service-entries/${rejectedEntry.body._id}/accept`, t['hod.it'], {})).status === 403);

  const scanner = await acceptedPo('Ultrasound scanner', 'EQUIPMENT', 1, 2000);
  check('commissioning waits for delivery', (await call('POST', '/service-entries', t.store, { purchaseOrderId: scanner.po._id, poItemId: scanner.po.items[0]._id, quantity: 1, completedOn: new Date().toISOString() })).status === 422);
  await call('POST', '/grn', t.store, grnFor(scanner.po, { receivedQty: 1, acceptedQty: 1, serialNumbers: ['US-1'] }));
  const eqEarly = await call('POST', '/invoices', t.vendor1, billOf(scanner.po, 'GL-EQ1', 1));
  check('equipment invoiced before commissioning waits', eqEarly.status === 201 && eqEarly.body.match.status === 'PENDING', eqEarly.body);
  await call('POST', `/invoices/${eqEarly.body._id}/reject`, t.finance, { reason: 'Test of an early invoice' });
  const commissioning = await call('POST', '/service-entries', t.store, { purchaseOrderId: scanner.po._id, poItemId: scanner.po.items[0]._id, quantity: 1, completedOn: new Date().toISOString(), remarks: 'Installed and calibrated' });
  check('commissioning is recorded', commissioning.status === 201 && commissioning.body.type === 'COMMISSIONING', commissioning.body);
  await call('POST', `/service-entries/${commissioning.body._id}/accept`, t['hod.it'], {});
  check('commissioned equipment is billable', (await call('POST', '/invoices', t.vendor1, billOf(scanner.po, 'GL-EQ2', 1))).body.status === 'MATCHED');

  // ---- PR and payment approval chains --------------------------------------------------------
  const bigPr = await raisePr('Operating table', 'EQUIPMENT', 1, 1_200_000);
  check('a high-value PR gets the rule chain', (await call('GET', `/requisitions/${bigPr._id}`, t['hod.it'])).body.approvals.map((a: any) => a.role).join() === 'HOD,FINANCE');
  check('Finance cannot approve ahead of the HOD', /pending at HOD/.test((await call('POST', `/requisitions/${bigPr._id}/approve`, t.finance, {})).body.message));
  const committedBeforePr = await committedNow();
  const hodStep = await call('POST', `/requisitions/${bigPr._id}/approve`, t['hod.it'], {});
  check('the HOD step leaves the PR pending, with no budget locked', hodStep.body.status === 'SUBMITTED' && (await committedNow()) === committedBeforePr, hodStep.body);
  const bigListed = ((await call('GET', '/requisitions', t.requester)).body as any[]).find((p) => p._id === bigPr._id);
  check('the requester can see it is pending at Finance, by name', bigListed.pendingAt.role === 'FINANCE' && /Farhan/.test(bigListed.pendingAt.label), bigListed.pendingAt);
  const prRace = await Promise.all([1, 2].map(() => call('POST', `/requisitions/${bigPr._id}/approve`, t.finance, {})));
  check('the final step locks the budget exactly once', prRace.filter((r) => r.status === 200).length === 1 && (await committedNow()) === committedBeforePr + 1_200_000, prRace.map((r) => r.status));
  await call('POST', `/requisitions/${bigPr._id}/cancel`, t['hod.it'], { reason: 'Test finished' });

  const pricedPo = await acceptedPo('CT scanner tube', 'GOODS', 1, 1_100_000);
  await call('POST', '/grn', t.store, grnFor(pricedPo.po, { receivedQty: 1, acceptedQty: 1 }));
  const bigInvoice = await call('POST', '/invoices', t.vendor1, billOf(pricedPo.po, 'GL-BIG', 1));
  await call('POST', `/invoices/${bigInvoice.body._id}/book`, t.finance, { glAccount: '5000' });
  const bigTax = await call('POST', `/treasury/invoices/${bigInvoice.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
  check('a high-value payment waits for its chain', bigTax.body.payment.status === 'PENDING_APPROVAL' && bigTax.body.payment.approvals.map((a: any) => a.role).join() === 'HOD,ADMIN', bigTax.body.payment);
  const bigPayId = bigTax.body.payment._id;
  check('it cannot be released before approval', (await call('POST', `/treasury/payments/${bigPayId}/release`, t.finance, { mode: 'RTGS' })).status === 422);
  check('another department HOD cannot approve it', (await call('POST', `/treasury/payments/${bigPayId}/approve`, t['hod.ops'], {})).status === 403);
  check('it is in the right HOD queue only', ((await call('GET', '/treasury/payments/my-approvals', t['hod.it'])).body as any[]).some((p) => p._id === bigPayId) && !((await call('GET', '/treasury/payments/my-approvals', t['hod.ops'])).body as any[]).some((p) => p._id === bigPayId));
  check('the HOD can reject it, into the failed queue', (await call('POST', `/treasury/payments/${bigPayId}/reject`, t['hod.it'], { remarks: 'Check the invoice' })).body.status === 'FAILED');
  check('a retry restarts the chain rather than paying', (await call('POST', `/treasury/payments/${bigPayId}/retry`, t.finance, { mode: 'RTGS' })).body.status === 'PENDING_APPROVAL');
  check('the HOD approves level 1', (await call('POST', `/treasury/payments/${bigPayId}/approve`, t['hod.it'], {})).body.status === 'PENDING_APPROVAL');
  check('the same person cannot approve twice', (await call('POST', `/treasury/payments/${bigPayId}/approve`, t['hod.it'], {})).status === 403);
  check('Admin approves the final level', (await call('POST', `/treasury/payments/${bigPayId}/approve`, t.admin, {})).body.status === 'PENDING_RELEASE');
  const invalidChain = await call('POST', '/admin/doa-rules', t.admin, { name: 'Bad chain', documentType: 'PAYMENT', minAmount: 0, levels: [{ level: 1, role: 'TREASURY' }] });
  check('a payment chain that would deadlock is refused', invalidChain.status === 422, invalidChain.body);

  // ---- Emergency purchases --------------------------------------------------------------------
  check('an emergency PR needs a reason', (await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Blood bags', priority: 'CRITICAL', isEmergency: true, items: [{ description: 'Blood bags', quantity: 1, uom: 'EA', estimatedUnitPrice: 10 }] })).status === 422);
  const emergencyPr = await raisePr('Blood bags', 'BATCH', 10, 500, { isEmergency: true, emergencyReason: 'Mass casualty event, stock out in the ER' });
  const emergencyItem = emergencyPr.items[0]._id;
  const emergencyBody = { requisitionId: emergencyPr._id, vendorId: vendorIdOne, prices: { [emergencyItem]: 480 }, justification: 'Mass casualty event, nearest stockist' };
  check('the emergency route needs HOD approval first', (await call('POST', '/sourcing/emergency-purchases', t.procurement, emergencyBody)).status === 422);
  const emergencyHod = await call('POST', `/requisitions/${emergencyPr._id}/approve`, t['hod.it'], {});
  check('the HOD alone approves an emergency PR', emergencyHod.body.status === 'APPROVED' && emergencyHod.body.approvals.length === 1, emergencyHod.body);
  check('the emergency route has a value cap', /capped/.test((await call('POST', '/sourcing/emergency-purchases', t.procurement, { ...emergencyBody, prices: { [emergencyItem]: 20000 } })).body.message));
  check('every line needs a price', (await call('POST', '/sourcing/emergency-purchases', t.procurement, { ...emergencyBody, prices: {} })).status === 422);
  check('a vendor cannot use the emergency route', (await call('POST', '/sourcing/emergency-purchases', t.vendor1, emergencyBody)).status === 403);
  const emergencyRace = await Promise.all([1, 2].map(() => call('POST', '/sourcing/emergency-purchases', t.procurement, emergencyBody)));
  const emergencyWin = emergencyRace.find((r) => r.status === 201);
  check('an emergency PR is bought once', emergencyRace.filter((r) => r.status === 201).length === 1 && !!emergencyWin, emergencyRace.map((r) => [r.status, r.body.message]));
  const ePo = emergencyWin!.body.po;
  check('the emergency PO skips prior approval and is issued at once', ePo.status === 'ISSUED' && !!ePo.issuedAt && ePo.isEmergency && ePo.approvals.length === 0, ePo);
  check('it is a normal awarded RFQ for the chosen vendor', ((await call('GET', '/sourcing/rfqs?status=AWARDED', t.vendor1)).body as any[]).some((r) => r._id === emergencyWin!.body.rfq._id));
  check('no other vendor sees it', !((await call('GET', '/sourcing/rfqs', t.vendor2)).body as any[]).some((r) => r._id === emergencyWin!.body.rfq._id));
  await call('POST', '/grn', t.store, grnFor(ePo, { receivedQty: 10, acceptedQty: 10, batchNumber: 'BB-1', expiryDate: days(200) }));
  const eInvoice = await call('POST', '/invoices', t.vendor1, billOf(ePo, 'GL-E1', 10));
  await call('POST', `/invoices/${eInvoice.body._id}/book`, t.finance, { glAccount: '5000' });
  const unratified = await call('POST', `/treasury/invoices/${eInvoice.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
  check('an unratified emergency purchase cannot be paid', unratified.status === 422 && /ratify/.test(unratified.body.message), unratified.body);
  check('it waits in the Finance queue', ((await call('GET', '/treasury/queue', t.finance)).body.ratifications as any[]).some((p) => p._id === emergencyPr._id));
  check('only Finance ratifies', (await call('POST', `/requisitions/${emergencyPr._id}/ratify`, t.procurement, { decision: 'RATIFY' })).status === 403);
  check('refusing needs a reason', (await call('POST', `/requisitions/${emergencyPr._id}/ratify`, t.finance, { decision: 'REJECT' })).status === 422);
  check('Finance ratifies', (await call('POST', `/requisitions/${emergencyPr._id}/ratify`, t.finance, { decision: 'RATIFY', remarks: 'Confirmed with the ER' })).body.ratification.status === 'RATIFIED');
  check('ratification happens once', (await call('POST', `/requisitions/${emergencyPr._id}/ratify`, t.finance, { decision: 'RATIFY' })).status === 422);
  const eTax = await call('POST', `/treasury/invoices/${eInvoice.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
  check('once ratified it can be paid', eTax.status === 200, eTax.body);

  // ---- Bank integration, against a mock bank ---------------------------------------------------
  type Mode = 'accept' | 'success' | 'refuse' | 'down' | 'hang';
  let bankMode: Mode = 'accept';
  const bankCalls: { reference: string; key?: string; amount: number; auth?: string }[] = [];
  const bankOutcome: Record<string, object> = {};
  const bank = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: object) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET') {
        const outcome = bankOutcome[req.url!.split('/').pop()!];
        return send(outcome ? 200 : 404, outcome ?? {});
      }
      const payout = JSON.parse(raw);
      bankCalls.push({ reference: payout.reference, key: req.headers['idempotency-key'] as string, amount: payout.amount, auth: req.headers.authorization });
      if (bankMode === 'down') return send(503, { message: 'Maintenance' });
      if (bankMode === 'hang') return;
      if (bankMode === 'refuse') return send(400, { message: 'Beneficiary account is closed' });
      if (bankMode === 'success') return send(200, { status: 'SUCCESS', utr: `UTR${payout.reference}` });
      return send(202, { status: 'ACCEPTED', id: payout.reference });
    });
  });
  await new Promise<void>((resolve) => bank.listen(0, resolve));
  env.bankApiUrl = `http://127.0.0.1:${(bank.address() as AddressInfo).port}`;
  env.bankApiKey = 'test-key';
  env.bankWebhookSecret = 'test-webhook-secret';
  env.bankTimeoutMs = 400;
  const webhook = async (body: object, secret = 'test-webhook-secret') => {
    const raw = JSON.stringify(body);
    const res = await fetch(`${base}/treasury/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bank-Signature': createHmac('sha256', secret).update(raw).digest('hex') },
      body: raw,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const paymentOf = async (id: string) => ((await call('GET', '/treasury/payments', t.finance)).body as any[]).find((p) => p._id === id);
  /** A payment staged for release: the invoice is booked and verified. */
  const stagedPayment = async (title: string) => {
    const { po: bankPo } = await acceptedPo(title, 'GOODS', 1, 1000);
    await call('POST', '/grn', t.store, grnFor(bankPo, { receivedQty: 1, acceptedQty: 1 }));
    const inv = await call('POST', '/invoices', t.vendor1, billOf(bankPo, `GL-${title.replace(/\s/g, '')}`, 1));
    await call('POST', `/invoices/${inv.body._id}/book`, t.finance, { glAccount: '5000' });
    const taxed = await call('POST', `/treasury/invoices/${inv.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
    return { payment: taxed.body.payment, invoiceId: inv.body._id, po: bankPo };
  };
  const invoiceStatus = async (id: string) => (await call('GET', `/invoices/${id}`, t.finance)).body.status;

  const pay1 = await stagedPayment('Bank test one');
  const consumedBank = (await budget()).consumed;
  const raceRelease = await Promise.all([1, 2, 3].map(() => call('POST', `/treasury/payments/${pay1.payment._id}/release`, t.finance, { mode: 'NEFT' })));
  check('simultaneous releases reach the bank once', bankCalls.length === 1 && raceRelease.filter((r) => r.status === 202).length === 1, [bankCalls.length, raceRelease.map((r) => r.status)]);
  check('the bank call is authenticated, with an idempotency key', bankCalls[0]?.auth === 'Bearer test-key' && bankCalls[0]?.key === bankCalls[0]?.reference && bankCalls[0]?.amount === pay1.payment.netAmount, bankCalls[0]);
  const inFlight = await paymentOf(pay1.payment._id);
  check('an accepted transfer is processing, not paid', inFlight.status === 'PROCESSING' && !inFlight.utr && (await invoiceStatus(pay1.invoiceId)) === 'TAX_VERIFIED', inFlight);
  check('no budget moves until the bank confirms', (await budget()).consumed === consumedBank);
  check('a wrong webhook signature is refused', (await webhook({ reference: inFlight.bankReference, status: 'SUCCESS', utr: 'FAKE' }, 'wrong-secret')).status === 401);
  check('an unsigned webhook is refused', (await call('POST', '/treasury/payments/webhook', undefined, { reference: inFlight.bankReference, status: 'SUCCESS', utr: 'FAKE' })).status === 401);
  check('a tampered status is still unpaid', (await paymentOf(pay1.payment._id)).status === 'PROCESSING');
  check('a webhook with the wrong amount is refused', (await webhook({ reference: inFlight.bankReference, status: 'SUCCESS', amount: 1 })).status === 422);
  const good = await webhook({ reference: inFlight.bankReference, status: 'SUCCESS', utr: 'UTR-REAL-1', amount: pay1.payment.netAmount });
  check('a signed webhook settles the payment', good.status === 200 && good.body.applied, good.body);
  const settled = await paymentOf(pay1.payment._id);
  check('the UTR is recorded and it is not marked simulated', settled.status === 'RELEASED' && settled.utr === 'UTR-REAL-1' && !settled.simulated, settled);
  check('the invoice is paid and the budget moves', (await invoiceStatus(pay1.invoiceId)) === 'PAID' && (await budget()).consumed === consumedBank + 1000);
  const replay = await webhook({ reference: inFlight.bankReference, status: 'SUCCESS', utr: 'UTR-REAL-1' });
  check('a repeated webhook changes nothing', replay.status === 200 && !replay.body.applied && (await budget()).consumed === consumedBank + 1000, replay.body);
  const lateFail = await webhook({ reference: inFlight.bankReference, status: 'FAILED', failureReason: 'Too late' });
  check('a failure after success changes nothing', !lateFail.body.applied && (await paymentOf(pay1.payment._id)).status === 'RELEASED');
  check('an unknown reference is ignored without an error', (await webhook({ reference: 'NOPE-1', status: 'SUCCESS' })).body.applied === false);

  const pay2 = await stagedPayment('Bank test two');
  const callsBefore = bankCalls.length;
  await call('POST', `/treasury/payments/${pay2.payment._id}/release`, t.finance, { mode: 'NEFT' });
  const firstReference = (await paymentOf(pay2.payment._id)).bankReference;
  await webhook({ reference: firstReference, status: 'FAILED', failureReason: 'Account closed' });
  const failedPayment = await paymentOf(pay2.payment._id);
  check('a reported failure goes to the failed queue, unpaid', failedPayment.status === 'FAILED' && failedPayment.failureReason === 'Account closed' && (await invoiceStatus(pay2.invoiceId)) === 'TAX_VERIFIED', failedPayment);
  check('it shows in the queue', ((await call('GET', '/treasury/queue', t.finance)).body.failed as any[]).some((p) => p._id === pay2.payment._id));
  check('release cannot be used on a failed payment', (await call('POST', `/treasury/payments/${pay2.payment._id}/release`, t.finance, { mode: 'NEFT' })).status === 422);
  await call('PATCH', '/vendors/me', t.vendor1, { bankDetails: { accountName: 'TechNova Systems Pvt Ltd', accountNumber: '111122223333', ifsc: 'HDFC0000999', bankName: 'HDFC Bank' } });
  const retried = await call('POST', `/treasury/payments/${pay2.payment._id}/retry`, t.finance, { mode: 'IMPS' });
  const afterRetry = await paymentOf(pay2.payment._id);
  check('a retry uses a new reference and the corrected account', retried.status === 202 && afterRetry.bankReference !== firstReference && afterRetry.beneficiary.accountNumber === '111122223333' && bankCalls.length === callsBefore + 2, [afterRetry, bankCalls.length]);
  const stale = await webhook({ reference: firstReference, status: 'SUCCESS', utr: 'OLD' });
  check('a report for an earlier attempt is not applied', stale.body.applied === false && (await paymentOf(pay2.payment._id)).status === 'PROCESSING', stale.body);
  await webhook({ reference: afterRetry.bankReference, status: 'SUCCESS', utr: 'UTR-2' });
  check('the retry can settle', (await invoiceStatus(pay2.invoiceId)) === 'PAID');

  const pay3 = await stagedPayment('Bank test three');
  bankMode = 'refuse';
  const refusedRelease = await call('POST', `/treasury/payments/${pay3.payment._id}/release`, t.finance, { mode: 'NEFT' });
  check('a refusal is reported at once and queued', refusedRelease.status === 422 && /account is closed/.test(refusedRelease.body.message) && (await paymentOf(pay3.payment._id)).status === 'FAILED', refusedRelease.body);
  bankMode = 'down';
  const unknownOutcome = await call('POST', `/treasury/payments/${pay3.payment._id}/retry`, t.finance, { mode: 'NEFT' });
  const stillOpen = await paymentOf(pay3.payment._id);
  check('a bank outage leaves the outcome unknown, not failed', unknownOutcome.status === 202 && stillOpen.status === 'PROCESSING', stillOpen);
  check('an unknown outcome cannot be retried, which could pay twice', (await call('POST', `/treasury/payments/${pay3.payment._id}/retry`, t.finance, { mode: 'NEFT' })).status === 422);
  check('a status check with no answer changes nothing', (await call('POST', `/treasury/payments/${pay3.payment._id}/check-status`, t.finance)).status === 503 && (await paymentOf(pay3.payment._id)).status === 'PROCESSING');
  bankOutcome[stillOpen.bankReference] = { status: 'SUCCESS', utr: 'UTR-CHECKED' };
  const checked = await call('POST', `/treasury/payments/${pay3.payment._id}/check-status`, t.finance);
  check('a status check settles it', checked.status === 200 && checked.body.utr === 'UTR-CHECKED' && (await invoiceStatus(pay3.invoiceId)) === 'PAID', checked.body);

  bankMode = 'accept';
  const pay4 = await stagedPayment('Bank test four');
  bankMode = 'hang';
  const hung = await call('POST', `/treasury/payments/${pay4.payment._id}/release`, t.finance, { mode: 'NEFT' });
  check('a bank timeout also leaves the outcome unknown', hung.status === 202 && (await paymentOf(pay4.payment._id)).status === 'PROCESSING', hung.body);
  bankMode = 'success';
  const pay5 = await stagedPayment('Bank test five');
  const instant = await call('POST', `/treasury/payments/${pay5.payment._id}/release`, t.finance, { mode: 'NEFT' });
  check('an instant success settles at once', instant.status === 200 && instant.body.status === 'RELEASED' && !instant.body.simulated, instant.body);
  env.bankWebhookSecret = undefined;
  check('the webhook is shut without a configured secret', (await webhook({ reference: 'X', status: 'SUCCESS' })).status === 401);

  // Back to no bank: simulated outside production; in production (Phase 120) released by hand, paid outside the app.
  bank.closeAllConnections();
  bank.close();
  env.bankApiUrl = undefined;
  const pay6 = await stagedPayment('Bank test six');
  env.isProduction = true;
  const prodNoBank = await call('POST', `/treasury/payments/${pay6.payment._id}/release`, t.finance, { mode: 'NEFT' });
  env.isProduction = false;
  check('production with no bank configured: Finance releases it by hand, marked manual, with a MANUAL reference', prodNoBank.status === 200 && prodNoBank.body.status === 'RELEASED' && prodNoBank.body.manualRelease === true && !prodNoBank.body.simulated && prodNoBank.body.utr === `MANUAL-NEFT-${prodNoBank.body.paymentRef}-1`, prodNoBank.body);
  const pay6b = await stagedPayment('Bank test six b');
  env.isProduction = true;
  const prodWithUtr = await call('POST', `/treasury/payments/${pay6b.payment._id}/release`, t.finance, { mode: 'NEFT', utr: 'UTR998877' });
  env.isProduction = false;
  check('a manual release keeps the UTR Finance gives', prodWithUtr.status === 200 && prodWithUtr.body.utr === 'UTR998877' && prodWithUtr.body.manualRelease === true, prodWithUtr.body);
  const pay6c = await stagedPayment('Bank test six c');
  const simulated = await call('POST', `/treasury/payments/${pay6c.payment._id}/release`, t.finance, { mode: 'NEFT' });
  check('outside production a transfer is marked simulated', simulated.body.simulated === true && simulated.body.utr.startsWith('SIM-'), simulated.body);

  // ---- Journey path and workflow locks ---------------------------------------------------------
  const journeyFor = async (who: string) => (await call('GET', '/journey', t[who])).body;
  check('no journey without a session', (await call('GET', '/journey')).status === 401);
  const lockPr = await raisePr('Journey PR', 'GOODS', 1, 100);
  const requesterJourney = await journeyFor('requester');
  const lockTrack = requesterJourney.tracks.find((tr: any) => tr.reference === lockPr.prNumber);
  check('the requester sees the approval pending at their HOD, by name', lockTrack?.pendingAt?.role === 'HOD' && /Harish/.test(lockTrack.message) && !lockTrack.yourAction, lockTrack);
  check('steps after the current one are locked', lockTrack?.steps.find((s: any) => s.label === 'HOD approval').state === 'current' && lockTrack?.steps.find((s: any) => s.label === 'Vendor selected').state === 'locked', lockTrack?.steps);
  const hodJourney = await journeyFor('hod.it');
  check('the HOD sees the same PR as their action, first', hodJourney.tracks[0].yourAction && hodJourney.yourActions >= 1 && hodJourney.tracks.some((tr: any) => tr.reference === lockPr.prNumber && tr.yourAction), hodJourney.tracks[0]);
  check('another department HOD does not see it', !(await journeyFor('hod.ops')).tracks.some((tr: any) => tr.reference === lockPr.prNumber));
  check('Store sees no requisitions', !(await journeyFor('store')).tracks.some((tr: any) => tr.reference === lockPr.prNumber));
  const storePo = await acceptedPo('Journey Store', 'GOODS', 1, 10);
  const storeBeforeInvoice = (await journeyFor('store')).tracks.find((tr: any) => tr.reference === storePo.po.poNumber);
  check('before the vendor invoice, the Store waits for it', !!storeBeforeInvoice && !storeBeforeInvoice.yourAction && storeBeforeInvoice.steps.find((s: any) => s.state === 'current')?.label === 'Invoice', storeBeforeInvoice);
  const storeInvoice = await call('POST', '/invoices', t.vendor1, billOf(storePo.po, 'J-STORE-1', 1));
  const storeTrack = (await journeyFor('store')).tracks.find((tr: any) => tr.reference === storePo.po.poNumber);
  check('Store sees receipt and inspection as their action', storeTrack?.yourAction && storeTrack.steps.some((s: any) => s.label === 'Goods receipt & inspection' && s.state === 'current') && !storeTrack.steps.some((s: any) => s.label === 'Quality inspection'), storeTrack);
  await call('POST', '/grn', t.store, grnFor(storePo.po, { receivedQty: 1, acceptedQty: 1 }));
  const financeTrack = (await journeyFor('finance')).tracks.find((tr: any) => tr.reference === storePo.po.poNumber);
  check('after the GRN the waiting invoice is matched, and it is with Finance', financeTrack?.pendingAt?.role === 'FINANCE' && (await call('GET', `/invoices/${storeInvoice.body._id}`, t.finance)).body.status === 'MATCHED', financeTrack?.pendingAt);

  const jPr = await approvedPr('Journey privacy', 'GOODS', 1, 1000);
  const jRfq = await publishedRfq('Journey privacy RFQ', jPr._id);
  const jWin = await placeBid(jRfq, 'vendor1', 1000);
  await placeBid(jRfq, 'vendor2', 1100);
  const openJourney = (await journeyFor('vendor2')).tracks.find((tr: any) => tr.reference === jRfq.rfqNumber);
  check('an open RFQ tells the vendor they can still revise', /Bidding is open/.test(openJourney?.message), openJourney);
  await call('POST', `/sourcing/rfqs/${jRfq._id}/close`, t.procurement);
  const loserTrack = async () => (await journeyFor('vendor2')).tracks.find((tr: any) => tr.reference === jRfq.rfqNumber);
  const loserJourneyBefore = await loserTrack();
  const jAward = await call('POST', `/sourcing/rfqs/${jRfq._id}/award`, t.procurement, { bidId: jWin.body._id });
  check('a losing vendor journey is identical across the award', JSON.stringify(await loserTrack()) === JSON.stringify(loserJourneyBefore), [loserJourneyBefore, await loserTrack()]);
  check('a losing vendor journey never mentions selection', !/Selected|Awarded|PO /.test(JSON.stringify(loserJourneyBefore)), loserJourneyBefore);
  const winnerTrack = (await journeyFor('vendor1')).tracks.find((tr: any) => tr.reference === jAward.body.po.poNumber);
  check('the winner sees they were selected and the PO received at once, with no staff names', winnerTrack?.steps.some((s: any) => s.label === 'Selected by the buyer' && s.state === 'done') && winnerTrack?.steps.some((s: any) => s.label === 'PO received' && s.state === 'done') && winnerTrack?.pendingAt.userName === undefined, winnerTrack);
  await approveAndIssue(jAward.body.po);
  const issuedTrack = (await journeyFor('vendor1')).tracks.find((tr: any) => tr.reference === jAward.body.po.poNumber);
  check('once issued the vendor invoices first, with no acknowledgement step', issuedTrack?.yourAction && issuedTrack.actionLabel === 'Submit invoice' && !issuedTrack.steps.some((s: any) => /cknowledge/.test(s.label)), issuedTrack);
  const vendorJourneyText = JSON.stringify(await journeyFor('vendor1'));
  check('a vendor journey carries no internal names', !/Farhan|Priya|Harish|Sunil/.test(vendorJourneyText), vendorJourneyText.slice(0, 200));
  const vendorPoRow = ((await call('GET', '/purchase-orders', t.vendor1)).body as any[]).find((p) => p._id === jAward.body.po._id);
  check('a vendor PO row carries no internal names', vendorPoRow.pendingAt.label === 'Store' && !vendorPoRow.pendingAt.userName, vendorPoRow.pendingAt);
  const lockPo = await acceptedPo('Lock PO', 'GOODS', 1, 50000);
  const internalPoRow = ((await call('GET', '/purchase-orders', t.finance)).body as any[]).find((p) => p._id === lockPo.po._id);
  check('an internal PO row says who it waits on, by name', internalPoRow.pendingAt.role === 'STORE' && /Sunil/.test(internalPoRow.pendingAt.label), internalPoRow.pendingAt);
  check('a vendor PO row does not expose who created it', vendorPoRow.createdBy === undefined, vendorPoRow.createdBy);
  check('rich PO labels have what they need', internalPoRow.vendor.contactPerson === 'Vikram Shah' && !!internalPoRow.vendor.companyName && internalPoRow.items[0].description === 'Lock PO' && !!internalPoRow.createdAt, internalPoRow.vendor);

  // ---- PR department, item types, catalog and messages -----------------------------------------
  const noDept = await call('POST', '/requisitions', t.requester, { title: 'No department', priority: 'LOW', items: [{ description: 'Pens', quantity: 1, uom: 'EA', estimatedUnitPrice: 10 }] });
  check('a PR needs a department', noDept.status === 422 && JSON.stringify(noDept.body).includes('department'), noDept.body);
  const opsId = options.departments.find((d: { code: string }) => d.code === 'OPS')._id;
  const opsPr = (await call('POST', '/requisitions', t.requester, { department: opsId, title: 'Ops chairs', priority: 'LOW', items: [{ description: 'Chair', quantity: 2, uom: 'EA', estimatedUnitPrice: 500 }] })).body;
  check('the chosen department is kept on the PR', opsPr.department === opsId, opsPr.department);
  await call('POST', `/requisitions/${opsPr._id}/submit`, t.requester);
  check('it routes to that department HOD, not the requester HOD', (await call('POST', `/requisitions/${opsPr._id}/approve`, t['hod.it'], {})).status === 404 && (await call('POST', `/requisitions/${opsPr._id}/approve`, t['hod.ops'], {})).body.status === 'APPROVED');
  check('an unknown department is refused', (await call('POST', '/requisitions', t.requester, { department: '0123456789abcdef01234567', title: 'Nowhere', priority: 'LOW', items: [{ description: 'Pens', quantity: 1, uom: 'EA', estimatedUnitPrice: 10 }] })).status === 422);

  for (const type of ['SURGICAL_INSTRUMENT', 'CAPITAL_EQUIPMENT', 'LAB_REAGENT', 'IT_ELECTRONICS', 'MAINTENANCE']) {
    const created = await call('POST', '/requisitions', t.requester, { department: it._id, title: `Type ${type}`, priority: 'LOW', items: [{ description: `Type ${type}`, quantity: 1, uom: 'EA', estimatedUnitPrice: 10, itemType: type }] });
    check(`the new item type ${type} is accepted`, created.status === 201 && created.body.items[0].itemType === type, created.body);
  }
  const reagent = await acceptedPo('Blood test reagent', 'LAB_REAGENT', 2, 100);
  check('lab reagents need a batch and expiry, like drugs', /batch number/.test((await call('POST', '/grn', t.store, grnFor(reagent.po, { receivedQty: 2, acceptedQty: 2 }))).body.message));
  check('and are received with them', (await call('POST', '/grn', t.store, grnFor(reagent.po, { receivedQty: 2, acceptedQty: 2, batchNumber: 'R-1', expiryDate: days(60) }))).status === 201);
  const asset = await acceptedPo('MRI coil', 'CAPITAL_EQUIPMENT', 1, 5000);
  check('capital equipment needs serials, like equipment', (await call('POST', '/grn', t.store, grnFor(asset.po, { receivedQty: 1, acceptedQty: 1 }))).status === 422);
  await call('POST', '/grn', t.store, grnFor(asset.po, { receivedQty: 1, acceptedQty: 1, serialNumbers: ['COIL-1'] }));
  const assetEarly = await call('POST', '/invoices', t.vendor1, billOf(asset.po, 'GL-ASSET0', 1));
  check('and an invoice before commissioning waits', assetEarly.status === 201 && assetEarly.body.match.status === 'PENDING', assetEarly.body);
  await call('POST', `/invoices/${assetEarly.body._id}/reject`, t.finance, { reason: 'Test of an early invoice' });
  const assetSignOff = await call('POST', '/service-entries', t.store, { purchaseOrderId: asset.po._id, poItemId: asset.po.items[0]._id, quantity: 1, completedOn: new Date().toISOString() });
  check('capital equipment is commissioned like equipment', assetSignOff.body.type === 'COMMISSIONING', assetSignOff.body);
  await call('POST', `/service-entries/${assetSignOff.body._id}/accept`, t['hod.it'], {});
  check('and is billable once commissioned', (await call('POST', '/invoices', t.vendor1, billOf(asset.po, 'GL-ASSET1', 1))).body.status === 'MATCHED');
  const tools = await acceptedPo('Forceps set', 'SURGICAL_INSTRUMENT', 3, 200);
  check('surgical instruments are received as general goods', (await call('POST', '/grn', t.store, grnFor(tools.po, { receivedQty: 3, acceptedQty: 3 }))).status === 201);

  const searchFor = async (q: string, who = 'requester') => call('GET', `/catalog/items?q=${encodeURIComponent(q)}`, t[who]);
  const laptop = (await searchFor('lapt')).body.find((i: any) => i.description === 'Laptop');
  check('the catalog suggests a bought item, with the last purchase price', laptop?.uom === 'EA' && laptop.estimatedUnitPrice === 48000, laptop);
  const forceps = (await searchFor('Forceps')).body[0];
  check('an item suggests its unit and price', forceps?.description === 'Forceps set' && forceps.uom === 'EA' && forceps.estimatedUnitPrice === 200, forceps);
  // Item codes are gone: one an old client still sends is ignored, and the line keeps a single name.
  const coded = await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Coded item', priority: 'LOW', items: [{ itemCode: 'SYR-10', description: 'Syringe 10ml luer', quantity: 1, uom: 'BOX', estimatedUnitPrice: 75 }] });
  check('an item code sent on a PR line is not stored', coded.status === 201 && coded.body.items[0].itemCode === undefined && coded.body.items[0].description === 'Syringe 10ml luer', coded.body.items);
  const syringe = (await searchFor('syringe 10')).body[0];
  check('a suggestion fills in the unit and price, with no item code', syringe?.description === 'Syringe 10ml luer' && syringe.itemCode === undefined && syringe.uom === 'BOX' && syringe.estimatedUnitPrice === 75, syringe);
  for (const path of ['/requisitions', '/sourcing/rfqs', '/purchase-orders']) {
    check(`no item code anywhere in ${path}`, !JSON.stringify((await call('GET', path, t.procurement)).body).includes('itemCode'));
  }
  check('a short search returns nothing', (await searchFor('a')).body.length === 0);
  check('search text is taken literally', (await searchFor('(*[')).status === 200);
  check('vendors cannot search the catalog', (await searchFor('lapt', 'vendor1')).status === 403);

  check('the post-action messages are gone', (await call('GET', '/notifications', t['hod.it'])).status === 404);

  // ---- PRs go live at once, can be edited or cancelled, and carry a conversation ----------------
  const livePr = await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Live at once', priority: 'LOW', items: [{ description: 'Cotton', quantity: 2, uom: 'EA', estimatedUnitPrice: 50 }] });
  check('a new PR goes straight to its approvers', livePr.status === 201 && livePr.body.status === 'SUBMITTED' && livePr.body.approvals[0].role === 'HOD', livePr.body);
  check('a PR that does not fit the budget is refused, not saved', (await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Too big', priority: 'LOW', items: [{ description: 'Wing', quantity: 1, uom: 'EA', estimatedUnitPrice: 999_999_999 }] })).status === 422 && !((await call('GET', '/requisitions', t.requester)).body as any[]).some((p) => p.title === 'Too big'));
  const edited = await call('PATCH', `/requisitions/${livePr.body._id}`, t.requester, { title: 'Live at once, edited', items: [{ description: 'Cotton', quantity: 5, uom: 'EA', estimatedUnitPrice: 50 }] });
  check('the requester edits a submitted PR', edited.status === 200 && edited.body.status === 'SUBMITTED' && edited.body.totalEstimate === 250 && edited.body.history.some((h: any) => h.action === 'EDITED'), edited.body);
  check('nobody else can edit it', (await call('PATCH', `/requisitions/${livePr.body._id}`, t['hod.it'], { title: 'Hijacked' })).status === 403);
  const chainPr = await raisePr('Edit resets the chain', 'GOODS', 1, 1_200_000);
  await call('POST', `/requisitions/${chainPr._id}/approve`, t['hod.it'], {});
  // Phase 23: once the HOD has approved, the PR is locked for the requester even while Finance has still to decide.
  const lockedEdit = await call('PATCH', `/requisitions/${chainPr._id}`, t.requester, { title: 'Edit after HOD approval' });
  check('a direct edit after HOD approval is refused', lockedEdit.status === 422 && /HOD has approved/.test(lockedEdit.body.message), lockedEdit.body);
  const stillApproved = (await call('GET', `/requisitions/${chainPr._id}`, t.requester)).body;
  check('the refused edit leaves the HOD approval and title in place', stillApproved.title === 'Edit resets the chain' && stillApproved.approvals[0].status === 'APPROVED' && stillApproved.status === 'SUBMITTED', stillApproved);
  const committedBeforeCancel = (await budget()).committed;
  check('the requester cancels their own submitted PR', (await call('POST', `/requisitions/${chainPr._id}/cancel`, t.requester, { reason: 'No longer needed' })).body.status === 'CANCELLED' && (await budget()).committed === committedBeforeCancel);
  const approvedOwn = await approvedPr('Cancel after approval', 'GOODS', 1, 300);
  const committedApproved = (await budget()).committed;
  check('cancelling an approved PR releases its budget', (await call('POST', `/requisitions/${approvedOwn._id}/cancel`, t.requester, { reason: 'Bought elsewhere' })).body.status === 'CANCELLED' && (await budget()).committed === committedApproved - 300);
  check('an approved PR can no longer be edited', (await call('PATCH', `/requisitions/${(await approvedPr('Locked edit', 'GOODS', 1, 10))._id}`, t.requester, { title: 'Too late' })).status === 422);
  check('a PR under sourcing cannot be cancelled', (await call('POST', `/requisitions/${pr._id}/cancel`, t.requester, { reason: 'Too late now' })).status === 422);

  const chatPr = livePr.body;
  check('an empty chat message is refused', (await call('POST', `/requisitions/${chatPr._id}/messages`, t.requester, { text: '  ' })).status === 422);
  const hello = await call('POST', `/requisitions/${chatPr._id}/messages`, t.requester, { text: 'Needed for the new ward' });
  check('the requester writes on the PR', hello.status === 201 && hello.body.readBy.length === 0, hello.body);
  check('the auditor reads without it counting as read', (await call('GET', `/requisitions/${chatPr._id}/messages`, t.auditor)).body.length === 1 && (await call('GET', `/requisitions/${chatPr._id}/messages`, t.requester)).body[0].readBy.length === 0);
  check('the auditor cannot write', (await call('POST', `/requisitions/${chatPr._id}/messages`, t.auditor, { text: 'Hi' })).status === 403);
  const hodView = (await call('GET', `/requisitions/${chatPr._id}/messages`, t['hod.it'])).body;
  check('the HOD sees the conversation', hodView[0].text === 'Needed for the new ward' && hodView[0].senderName === 'Riya Requester');
  await call('POST', `/requisitions/${chatPr._id}/messages`, t['hod.it'], { text: 'How many beds?' });
  const requesterView = (await call('GET', `/requisitions/${chatPr._id}/messages`, t.requester)).body;
  check('the sender sees who read it, the reply in order', requesterView[0].readBy.some((r: any) => r.name.startsWith('Harish')) && requesterView[1].text === 'How many beds?', requesterView);
  check('the reply is now read by the requester', (await call('GET', `/requisitions/${chatPr._id}/messages`, t['hod.it'])).body[1].readBy.some((r: any) => r.name === 'Riya Requester'));
  check('reading twice does not add a second receipt', (await call('GET', `/requisitions/${chatPr._id}/messages`, t['hod.it'])).body[0].readBy.length === 1);
  check('another department HOD cannot see it', (await call('GET', `/requisitions/${chatPr._id}/messages`, t['hod.ops'])).status === 404);
  check('Procurement cannot see a PR before approval', (await call('GET', `/requisitions/${chatPr._id}/messages`, t.procurement)).status === 404);
  check('a vendor cannot see the conversation of a PR that is not their order', (await call('GET', `/requisitions/${chatPr._id}/messages`, t.vendor1)).status === 404);

  // ---- Phase 24: the chat icon on each journey card, with the user's unread count -------------------
  const unread = async (who: string) => (await call('GET', '/chat/unread', t[who])).body;
  const prUnread = async (who: string, prId: string) => (await unread(who)).prs?.[prId] ?? 0;
  for (const who of accounts) check(`${who} gets their card badges`, (await call('GET', '/chat/unread', t[who])).status === 200);
  check('the sidebar inbox endpoint is gone', (await call('GET', '/requisitions/messages/unread', t.requester)).status === 404);
  await call('POST', `/requisitions/${chatPr._id}/messages`, t.requester, { text: 'Two more questions' });
  await call('POST', `/requisitions/${chatPr._id}/messages`, t.requester, { text: 'And a third' });
  check('the HOD has the 2 new messages unread on that PR', (await prUnread('hod.it', chatPr._id)) === 2, await unread('hod.it'));
  check('a sender never has their own messages unread', (await prUnread('requester', chatPr._id)) === 0, await unread('requester'));
  check('Finance has every message from others unread, each counted once', (await prUnread('finance', chatPr._id)) === 4, await unread('finance'));
  await call('GET', `/requisitions/${chatPr._id}/messages`, t['hod.it']);
  check('reading clears the count for the reader', (await prUnread('hod.it', chatPr._id)) === 0);
  check('one reader does not clear it for another', (await prUnread('finance', chatPr._id)) === 4);
  check('the auditor has the unread they have not looked at', (await prUnread('auditor', chatPr._id)) === 3, await unread('auditor'));
  await call('GET', `/requisitions/${chatPr._id}/messages`, t.auditor);
  check('the auditor reading clears only their own count', (await prUnread('auditor', chatPr._id)) === 0 && (await prUnread('finance', chatPr._id)) === 4);
  const afterAuditor = (await call('GET', `/requisitions/${chatPr._id}/messages`, t.requester)).body as any[];
  check('the auditor never shows in a read receipt', afterAuditor.every((m) => !m.readBy.some((r: any) => r.name === 'Asha Auditor')) && afterAuditor[3].readBy.some((r: any) => r.name.startsWith('Harish')), afterAuditor);
  check('a read receipt says when it was read', afterAuditor[3].readBy.every((r: any) => !!r.at));
  check('the Store has no say on a PR without a PO', (await call('GET', `/requisitions/${chatPr._id}/messages`, t.store)).status === 404 && (await prUnread('store', chatPr._id)) === 0);
  await call('POST', `/requisitions/${pr._id}/messages`, t.procurement, { text: 'Delivery is due on Friday' });
  check('the Store takes part once the PR has a PO', (await prUnread('store', pr._id)) === 1, await unread('store'));
  check('the Store can read and reply there', (await call('GET', `/requisitions/${pr._id}/messages`, t.store)).status === 200 && (await call('POST', `/requisitions/${pr._id}/messages`, t.store, { text: 'Dock 2 is ready' })).status === 201);
  check('a vendor is only counted on PRs whose PO is theirs', Object.keys((await unread('vendor1')).prs).every((id) => id !== chatPr._id) && !Object.keys((await unread('vendor2')).prs).includes(pr._id), [await unread('vendor1'), await unread('vendor2')]);

  // A vendor's private conversation with Procurement on an RFQ, carried on into their PO.
  const vendor1Tracks = (await call('GET', '/journey', t.vendor1)).body.tracks as any[];
  check('every vendor journey card carries its RFQ; only a selected vendor\'s card carries its PR', vendor1Tracks.length > 0 && vendor1Tracks.every((tr) => tr.rfqId === tr.id && (tr.prId === undefined || tr.steps.some((st: any) => st.label === 'Selected by the buyer' && st.state === 'done'))), vendor1Tracks.map((tr) => [tr.id, tr.rfqId, tr.prId]));
  const internalCard = (await call('GET', `/requisitions/${pr._id}/journey`, t.procurement)).body;
  check('an internal card carries its PR and RFQ', internalCard.prId === pr._id && internalCard.rfqId === rfq._id, internalCard);
  const v1Msg = await call('POST', `/chat/rfqs/${rfq._id}/messages`, t.vendor1, { text: 'When should we deliver?' });
  check('the vendor writes to the buyer on their RFQ', v1Msg.status === 201 && v1Msg.body.readBy.length === 0, v1Msg.body);
  check('Procurement sees it as unread on that RFQ', (await unread('procurement')).rfqs[rfq._id] === 1, await unread('procurement'));
  check('roles that do not deal with vendors are not counted', !(await unread('hod.it')).rfqs[rfq._id] && !(await unread('finance')).rfqs[rfq._id] && !(await unread('store')).rfqs[rfq._id]);
  check('those roles cannot open a vendor conversation', (await call('GET', `/chat/rfqs/${rfq._id}/vendors`, t['hod.it'])).status === 403 && (await call('GET', `/chat/rfqs/${rfq._id}/vendors/${vendorIdOne}/messages`, t.store)).status === 403);
  const threads = (await call('GET', `/chat/rfqs/${rfq._id}/vendors`, t.procurement)).body as any[];
  check('Procurement lists the vendor conversations on the RFQ, with unread', threads.some((x) => x.vendorId === vendorIdOne && x.unread === 1) && threads.some((x) => x.vendorId !== vendorIdOne), threads);
  const reply = await call('POST', `/chat/rfqs/${rfq._id}/vendors/${vendorIdOne}/messages`, t.procurement, { text: 'Monday, dock 2' });
  check('Procurement replies to that vendor', reply.status === 201, reply.body);
  check('reading the vendor conversation clears Procurement\'s count', ((await call('GET', `/chat/rfqs/${rfq._id}/vendors/${vendorIdOne}/messages`, t.procurement)).body as any[]).length === 2 && !(await unread('procurement')).rfqs[rfq._id]);
  check('the vendor has the reply unread on their card', (await unread('vendor1')).rfqs[rfq._id] === 1, await unread('vendor1'));
  const v1Conversation = (await call('GET', `/chat/rfqs/${rfq._id}/messages`, t.vendor1)).body as any[];
  check('the vendor sees the buyer team, never a staff name', v1Conversation[1].senderName === 'Procurement' && v1Conversation[0].readBy.every((r: any) => r.name === 'Procurement') && !/Priya/.test(JSON.stringify(v1Conversation)), v1Conversation);
  check('the vendor\'s blue ticks show the buyer read it', v1Conversation[0].readBy.length === 1, v1Conversation[0]);
  check('reading clears the vendor\'s count', !(await unread('vendor1')).rfqs[rfq._id]);
  check('another vendor never sees that conversation', ((await call('GET', `/chat/rfqs/${rfq._id}/messages`, t.vendor2)).body as any[]).length === 0 && !(await unread('vendor2')).rfqs[rfq._id]);
  check('a vendor cannot read another vendor\'s conversation by id', (await call('GET', `/chat/rfqs/${rfq._id}/vendors/${vendorIdOne}/messages`, t.vendor2)).status === 403);
  const inviteOnly = await publishedRfq('Invite-only chat', (await approvedPr('Invite-only chat', 'GOODS', 1, 100))._id, { invitedVendorIds: [vendor2Id] });
  check('a vendor cannot talk on an RFQ they were not invited to', (await call('POST', `/chat/rfqs/${inviteOnly._id}/messages`, t.vendor1, { text: 'Hi' })).status === 404 && (await call('POST', `/chat/rfqs/${inviteOnly._id}/messages`, t.vendor2, { text: 'A question' })).status === 201);
  // From the moment they are invited, before any bid: the buyer's replies, history, badges and ticks.
  check('an invited vendor\'s own message is not unread for them', !(await unread('vendor2')).rfqs[inviteOnly._id]);
  check('the vendor\'s card for the invitation offers the conversation', ((await call('GET', '/journey', t.vendor2)).body.tracks as any[]).some((tr) => tr.rfqId === inviteOnly._id), inviteOnly._id);
  await call('POST', `/chat/rfqs/${inviteOnly._id}/vendors/${vendor2Id}/messages`, t.procurement, { text: 'Please quote by Friday' });
  await call('POST', `/chat/rfqs/${inviteOnly._id}/vendors/${vendor2Id}/messages`, t.procurement, { text: 'Delivery to the main store' });
  check('the invited vendor has the buyer\'s 2 replies unread before bidding', (await unread('vendor2')).rfqs[inviteOnly._id] === 2, await unread('vendor2'));
  check('Procurement\'s own replies are not unread for Procurement: only the vendor\'s question is', (await unread('procurement')).rfqs[inviteOnly._id] === 1, await unread('procurement'));
  const invitedThread = (await call('GET', `/chat/rfqs/${inviteOnly._id}/messages`, t.vendor2)).body as any[];
  check('the invited vendor reads the whole conversation, the buyer shown by team', invitedThread.length === 3 && invitedThread[0].text === 'A question' && invitedThread[2].text === 'Delivery to the main store' && invitedThread[1].senderName === 'Procurement', invitedThread);
  check('reading clears the invited vendor\'s count', !(await unread('vendor2')).rfqs[inviteOnly._id]);
  const buyerSees = (await call('GET', `/chat/rfqs/${inviteOnly._id}/vendors/${vendor2Id}/messages`, t.procurement)).body as any[];
  check('the buyer sees blue ticks once the vendor has read the replies', buyerSees[2].readBy.some((r: any) => r.name === 'Meera Iyer'), buyerSees[2]);
  check('the auditor reads vendor conversations but cannot write', (await call('GET', `/chat/rfqs/${rfq._id}/vendors/${vendorIdOne}/messages`, t.auditor)).status === 200 && (await call('POST', `/chat/rfqs/${rfq._id}/vendors/${vendorIdOne}/messages`, t.auditor, { text: 'Hi' })).status === 403);
  check('the auditor never shows in the vendor\'s read receipts', ((await call('GET', `/chat/rfqs/${rfq._id}/messages`, t.vendor1)).body as any[]).every((m) => m.readBy.every((r: any) => r.name !== 'Audit')));
  check('vendor messages never appear in the internal PR conversation', !((await call('GET', `/requisitions/${pr._id}/messages`, t.procurement)).body as any[]).some((m) => m.text === 'When should we deliver?'));

  // ---- The selected vendor joins the PR/PO conversation from the moment they are selected ------------
  const gatePr = await approvedPr('Vendor chat gate', 'GOODS', 1, 200000);
  await call('POST', `/requisitions/${gatePr._id}/messages`, t.procurement, { text: 'Budget is tight on this one' });
  const gateRfq = await publishedRfq('Vendor chat gate RFQ', gatePr._id);
  await call('POST', `/requisitions/${gatePr._id}/messages`, t['hod.it'], { text: 'Keep the vendor out of this one' });
  const gateBid = await placeBid(gateRfq, 'vendor1', 200000);
  await placeBid(gateRfq, 'vendor2', 210000);
  await call('POST', `/sourcing/rfqs/${gateRfq._id}/close`, t.procurement);
  const gatePo = (await call('POST', `/sourcing/rfqs/${gateRfq._id}/award`, t.procurement, { bidId: gateBid.body._id })).body.po;
  check('(the gate PO waits for the HOD)', gatePo.status === 'PENDING_APPROVAL', gatePo);
  // Everything said on the PR before the vendor was selected stays hidden from them.
  check('internal messages from before the selection never count as unread for the vendor', (await prUnread('vendor1', gatePr._id)) === 0, await unread('vendor1'));
  const beforeWelcome = await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor1);
  check('the selected vendor sees none of the messages from before their selection', beforeWelcome.status === 200 && beforeWelcome.body.length === 0, beforeWelcome.body);
  const staffFull = (await call('GET', `/requisitions/${gatePr._id}/messages`, t.requester)).body as any[];
  check('staff still see the full history, including what came before the selection', staffFull.some((m) => m.text === 'Budget is tight on this one') && staffFull.some((m) => m.text === 'Keep the vendor out of this one'), staffFull.map((m) => m.text));
  check('the vendor opening the conversation leaves no read receipt on hidden messages', staffFull.every((m) => m.readBy.every((r: any) => r.name !== 'Vikram Shah')), staffFull);
  for (const who of ['hod.it', 'procurement', 'finance', 'admin']) {
    check(`${who} still sees the messages from before the selection`, ((await call('GET', `/requisitions/${gatePr._id}/messages`, t[who])).body as any[]).some((m) => m.text === 'Budget is tight on this one'));
  }
  await call('POST', `/requisitions/${gatePr._id}/messages`, t.procurement, { text: 'Welcome aboard' });
  check('a message sent after the selection reaches the vendor as unread', (await prUnread('vendor1', gatePr._id)) === 1, await unread('vendor1'));
  const pendingCard = ((await call('GET', '/journey', t.vendor1)).body.tracks as any[]).find((tr) => tr.rfqId === gateRfq._id);
  check('the selected vendor\'s card carries the PR conversation while the PO waits', pendingCard?.prId === gatePr._id && pendingCard.steps.some((st: any) => st.label === 'PO received' && st.state !== 'done'), pendingCard);
  const vendorHistory = await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor1);
  check('the vendor reads only what was said from their selection on, with staff shown by team', vendorHistory.status === 200 && vendorHistory.body.length === 1 && vendorHistory.body[0].text === 'Welcome aboard' && vendorHistory.body[0].senderName === 'Procurement' && !/Priya|Budget is tight|Keep the vendor out/.test(JSON.stringify(vendorHistory.body)), vendorHistory.body);
  check('reading clears that unread for the vendor', (await prUnread('vendor1', gatePr._id)) === 0);
  check('…and can post there before the PO is issued', (await call('POST', `/requisitions/${gatePr._id}/messages`, t.vendor1, { text: 'Stock is reserved for you' })).status === 201);
  await approveAndIssue(gatePo);
  check('the vendor keeps the conversation once the PO is issued', (await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor1)).status === 200);
  check('a losing vendor never joins', (await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor2)).status === 404 && (await call('POST', `/requisitions/${gatePr._id}/messages`, t.vendor2, { text: 'Me too' })).status === 404);
  const vendorPost = await call('POST', `/requisitions/${gatePr._id}/messages`, t.vendor1, { text: 'Dispatching on Monday' });
  check('the vendor posts in the PR/PO conversation', vendorPost.status === 201 && vendorPost.body.senderRole === 'VENDOR', vendorPost.body);
  check('staff see the vendor messages unread', (await prUnread('procurement', gatePr._id)) === 2 && (await prUnread('hod.it', gatePr._id)) >= 1 && (await prUnread('store', gatePr._id)) >= 1);
  const staffView = (await call('GET', `/requisitions/${gatePr._id}/messages`, t.procurement)).body as any[];
  check('staff see the vendor by name', staffView.filter((m) => m.senderRole === 'VENDOR').every((m) => m.senderName === 'Vikram Shah') && staffView.some((m) => m.senderRole === 'VENDOR'), staffView);
  await call('POST', `/requisitions/${gatePr._id}/messages`, t.procurement, { text: 'Monday works' });
  check('the vendor has the internal reply unread on their card', (await prUnread('vendor1', gatePr._id)) === 1, await unread('vendor1'));
  const vendorThread = (await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor1)).body as any[];
  const lastOwn = vendorThread.filter((m) => m.senderRole === 'VENDOR').pop();
  check('the vendor sees the reply, and blue ticks once staff read their message', vendorThread[vendorThread.length - 1].text === 'Monday works' && lastOwn.readBy.some((r: any) => r.name === 'Procurement') && lastOwn.readBy.every((r: any) => !/Priya/.test(r.name)), vendorThread);
  check('reading clears the vendor\'s count', (await prUnread('vendor1', gatePr._id)) === 0);
  const vendorCard = ((await call('GET', '/journey', t.vendor1)).body.tracks as any[]).find((tr) => tr.rfqId === gateRfq._id);
  check('the vendor\'s PO card carries the PR for its order conversation', vendorCard?.prId === gatePr._id && vendorCard.reference === gatePo.poNumber, vendorCard);
  check('a vendor still cannot open the PR itself', (await call('GET', `/requisitions/${gatePr._id}`, t.vendor1)).status === 403);

  // A cancelled PO sends the PR back to sourcing, and the vendor leaves its conversation.
  const dropPr = await approvedPr('Vendor chat drop', 'GOODS', 1, 200000);
  const dropRfq = await publishedRfq('Vendor chat drop RFQ', dropPr._id);
  const dropBid = await placeBid(dropRfq, 'vendor1', 200000);
  const dropPo = (await call('POST', `/sourcing/rfqs/${dropRfq._id}/award`, t.procurement, { bidId: dropBid.body._id })).body.po;
  check('(the selected vendor is in that conversation)', (await call('GET', `/requisitions/${dropPr._id}/messages`, t.vendor1)).status === 200);
  await call('POST', `/purchase-orders/${dropPo._id}/cancel`, t.procurement, { reason: 'Requirement changed' });
  check('once the PO is cancelled the vendor leaves the conversation', (await call('GET', `/requisitions/${dropPr._id}/messages`, t.vendor1)).status === 404 && !(await unread('vendor1')).prs[dropPr._id]);

  // Phase 26: a sender's own messages never count as unread for them, in any conversation.
  for (const who of ['requester', 'hod.it', 'procurement', 'store', 'finance', 'admin', 'vendor1']) {
    const before = await prUnread(who, gatePr._id);
    await call('GET', `/requisitions/${gatePr._id}/messages`, t[who]);
    await call('POST', `/requisitions/${gatePr._id}/messages`, t[who], { text: `From ${who}` });
    check(`${who}'s own message never counts as unread for them`, (await prUnread(who, gatePr._id)) === 0, [before, await unread(who)]);
  }
  check('everyone else has each of those messages unread once', (await prUnread('auditor', gatePr._id)) === ((await call('GET', `/requisitions/${gatePr._id}/messages`, t.procurement)).body as any[]).length, await unread('auditor'));
  check('auditor still sees the messages from before the selection', ((await call('GET', `/requisitions/${gatePr._id}/messages`, t.auditor)).body as any[]).some((m) => m.text === 'Budget is tight on this one'));
  const vendorFinal = (await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor1)).body as any[];
  const staffFinal = (await call('GET', `/requisitions/${gatePr._id}/messages`, t.procurement)).body as any[];
  check('at the end the vendor still sees only messages from their selection on', vendorFinal.length === staffFinal.length - 2 && !/Budget is tight|Keep the vendor out/.test(JSON.stringify(vendorFinal)), [vendorFinal.length, staffFinal.length]);
  const ownVendorNote = await call('POST', `/chat/rfqs/${gateRfq._id}/messages`, t.vendor1, { text: 'Private note to the buyer' });
  check('own messages in a private vendor conversation never count either', ownVendorNote.status === 201 && !(await unread('vendor1')).rfqs[gateRfq._id] && (await unread('procurement')).rfqs[gateRfq._id] === 1);
  await call('POST', `/chat/rfqs/${gateRfq._id}/vendors/${vendorIdOne}/messages`, t.procurement, { text: 'Noted' });
  check('…for the buyer too', (await unread('procurement')).rfqs[gateRfq._id] === 1 && (await unread('vendor1')).rfqs[gateRfq._id] === 1);

  await call('POST', `/purchase-orders/${gatePo._id}/cancel`, t.procurement, { reason: 'Requirement changed' });
  check('once the PO is cancelled, the vendor leaves the conversation', (await call('GET', `/requisitions/${gatePr._id}/messages`, t.vendor1)).status === 404 && !(await unread('vendor1')).prs[gatePr._id]);

  // ---- Phase 23: product title, PO title and description, carried from PR to GRN ------------------
  const titled = await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Office Equipment Purchase', justification: 'Business laptops for office use', priority: 'LOW', items: [{ title: 'Dell Latitude Laptop', description: 'Laptop for office use', quantity: 2, uom: 'EA', estimatedUnitPrice: 40000 }] });
  check('a PR line keeps its product title and description', titled.status === 201 && titled.body.items[0].title === 'Dell Latitude Laptop' && titled.body.items[0].description === 'Laptop for office use', titled.body);
  await call('POST', `/requisitions/${titled.body._id}/approve`, t['hod.it'], {});
  const titledRfq = await publishedRfq('Office Equipment Purchase', titled.body._id);
  check('the RFQ line carries the product title', titledRfq.items[0].title === 'Dell Latitude Laptop', titledRfq.items);
  const prRow = ((await call('GET', '/requisitions', t.procurement)).body as any[]).find((x) => x._id === titled.body._id);
  check('the PR row links to its exact RFQ', prRow.status === 'SOURCING' && prRow.rfq === titledRfq._id, prRow);
  check('a second RFQ for the same PR is refused', (await call('POST', '/sourcing/rfqs', t.procurement, { title: 'Again', requisitionIds: [titled.body._id], invitedVendorIds: [], closeAt: new Date(Date.now() + 3_600_000).toISOString() })).status === 422);
  const vendorItem = ((await call('GET', `/sourcing/rfqs/${titledRfq._id}`, t.vendor1)).body.items as any[])[0];
  check('the vendor sees the product title', vendorItem.title === 'Dell Latitude Laptop', vendorItem);
  const titledBid = await placeBid(titledRfq, 'vendor1', 40000);
  await call('POST', `/sourcing/rfqs/${titledRfq._id}/close`, t.procurement);
  const titledSheet = (await call('GET', `/sourcing/rfqs/${titledRfq._id}/bids`, t.procurement)).body as any[];
  check('the comparison sheet names the product', titledSheet[0].items[0].title === 'Dell Latitude Laptop', titledSheet[0].items);
  const titledAward = await call('POST', `/sourcing/rfqs/${titledRfq._id}/award`, t.procurement, { bidId: titledBid.body._id });
  const titledPo = titledAward.body.po;
  check('the PO line carries the product title and is issued at once', titledPo.items[0].title === 'Dell Latitude Laptop' && titledPo.status === 'ISSUED', titledPo);
  const storeRow = ((await call('GET', '/purchase-orders', t.store)).body as any[]).find((x) => x._id === titledPo._id);
  check('the Store PO list has what the GRN dropdown shows', storeRow.rfq.title === 'Office Equipment Purchase' && storeRow.vendor.companyName && storeRow.vendor.contactPerson && storeRow.items[0].title === 'Dell Latitude Laptop' && storeRow.items[0].description === 'Laptop for office use' && !!storeRow.createdAt, storeRow);
  const titledGrn = await call('POST', '/grn', t.store, grnFor(titledPo, { receivedQty: 2, acceptedQty: 2 }, 'CH-TITLE'));
  check('the GRN line carries the product title', titledGrn.status === 201 && titledGrn.body.items[0].title === 'Dell Latitude Laptop', titledGrn.body);
  const titledTrack = (await call('GET', `/requisitions/${titled.body._id}/journey`, t.requester)).body;
  check('a PO journey card has its RFQ title and the PR justification', titledTrack.reference === titledPo.poNumber && titledTrack.title === 'Office Equipment Purchase' && titledTrack.description === 'Business laptops for office use', titledTrack);
  const oldStyle = await call('POST', '/requisitions', t.requester, { department: it._id, title: 'No product title', priority: 'LOW', items: [{ description: 'Plain description', quantity: 1, uom: 'EA', estimatedUnitPrice: 10 }] });
  check('a line without a product title is still accepted', oldStyle.status === 201 && oldStyle.body.items[0].title === undefined, oldStyle.body);
  const prCard = (await call('GET', `/requisitions/${oldStyle.body._id}/journey`, t.requester)).body;
  check('a PR card with no justification has no description', prCard.title === 'No product title' && prCard.description === undefined, prCard);

  const prJourney = (await call('GET', `/requisitions/${chatPr._id}/journey`, t.requester)).body;
  check('a PR track carries its PR, for the chat', prJourney.prId === chatPr._id);
  const dashTrack = (await call('GET', '/journey', t['hod.it'])).body.tracks.find((tr: any) => tr.reference === chatPr.prNumber);
  check('the dashboard track carries its PR too', dashTrack?.prId === chatPr._id, dashTrack);
  check('a PO track carries the PR behind it', (await call('GET', `/requisitions/${pr._id}/journey`, t.requester)).body.prId === pr._id);
  check('a vendor track carries a PR only once they are selected', ((await call('GET', '/journey', t.vendor1)).body.tracks as any[]).every((tr) => tr.prId === undefined || tr.steps.some((st: any) => st.label === 'Selected by the buyer' && st.state === 'done')));
  check('a losing vendor track never carries a PR', ((await call('GET', '/journey', t.vendor2)).body.tracks as any[]).every((tr) => tr.prId === undefined || tr.steps.some((st: any) => st.label === 'Selected by the buyer' && st.state === 'done')));
  const prLabels = prJourney.steps.map((st: any) => st.label);
  check('a new PR shows its whole path, to payment', ['HOD approval', 'RFQ published', 'PO generated', 'Goods receipt & inspection', 'Invoice', 'Tax verification', 'Payment release', 'Closed'].every((l) => prLabels.includes(l)), prLabels);
  check('the path has no separate PO approval, issue or acknowledgement stages', !prLabels.some((l: string) => ['PO approval', 'PO issued', 'Vendor acknowledgement'].includes(l)), prLabels);
  check('each step says what it waits for or what happened', prJourney.steps[0].status === 'PR submitted' && prJourney.steps.find((st: any) => st.label === 'HOD approval').status === 'HOD approval pending: waiting for HOD review' && prJourney.steps.find((st: any) => st.label === 'Payment release').status === 'Upcoming', prJourney.steps.slice(0, 3));
  await call('POST', `/requisitions/${chatPr._id}/approve`, t['hod.it'], {});
  const approvedJourney = (await call('GET', `/requisitions/${chatPr._id}/journey`, t.requester)).body;
  check('a completed step says so', approvedJourney.steps.find((st: any) => st.label === 'HOD approval').status === 'HOD approval completed' && approvedJourney.steps.find((st: any) => st.state === 'current').status === 'Waiting for Procurement to initiate the RFQ', approvedJourney.steps.slice(0, 4));
  const poJourney = (await call('GET', `/requisitions/${pr._id}/journey`, t.requester)).body;
  check('a PR with a PO follows it through to the end', poJourney.reference === po.poNumber && poJourney.steps.every((st: any) => st.state === 'done'), poJourney.steps.filter((st: any) => st.state !== 'done'));
  check('a cancelled PR says why', /Cancelled: No longer needed/.test((await call('GET', `/requisitions/${chainPr._id}/journey`, t.requester)).body.message));

  const past = (await call('GET', '/vendors?status=APPROVED&past=true', t.procurement)).body as any[];
  check('past vendors are those who bid or supplied before', past.length === 2 && past.every((v) => ['vendor1@p2p.local', 'vendor2@p2p.local'].includes(v.email)), past.map((v) => v.email));
  const privatePr = await approvedPr('Private invite', 'GOODS', 1, 100);
  const privateRfq = (await call('POST', '/sourcing/rfqs', t.procurement, { title: 'Private invite', requisitionIds: [privatePr._id], invitedVendorIds: [past.find((v) => v.email === 'vendor2@p2p.local')._id], closeAt: closeAt() })).body;
  await call('POST', `/sourcing/rfqs/${privateRfq._id}/publish`, t.procurement);
  const seesRfq = async (who: string) => ((await call('GET', '/sourcing/rfqs', t[who])).body as any[]).some((r) => r._id === privateRfq._id);
  check('a private invitation reaches only the chosen vendor', (await seesRfq('vendor2')) && !(await seesRfq('vendor1')));
  const globalPr = await approvedPr('Global tender', 'GOODS', 1, 100);
  const globalRfq = (await call('POST', '/sourcing/rfqs', t.procurement, { title: 'Global tender', requisitionIds: [globalPr._id], invitedVendorIds: [], closeAt: closeAt() })).body;
  await call('POST', `/sourcing/rfqs/${globalRfq._id}/publish`, t.procurement);
  const allSee = await Promise.all(['vendor1', 'vendor2'].map(async (who) => ((await call('GET', '/sourcing/rfqs', t[who])).body as any[]).some((r) => r._id === globalRfq._id)));
  check('a global RFQ reaches every vendor', allSee.every(Boolean));

  // Every page each role uses loads without a permission error.
  const PAGE_CALLS: Record<string, string[]> = {
    requester: ['/journey', '/purchase-orders/summary', '/requisitions', '/admin/departments', '/catalog/items?q=co', '/purchase-orders', '/service-entries', `/requisitions/${chatPr._id}`, `/requisitions/${chatPr._id}/journey`, `/requisitions/${chatPr._id}/messages`],
    'hod.it': ['/journey', '/purchase-orders/summary', '/treasury/payments/my-approvals', '/requisitions', '/purchase-orders', '/service-entries', `/requisitions/${chatPr._id}/messages`],
    'hod.ops': ['/journey', '/purchase-orders/summary', '/treasury/payments/my-approvals', '/requisitions', '/purchase-orders', '/service-entries'],
    procurement: ['/journey', '/requisitions', '/vendors', '/vendors?status=APPROVED&past=true', '/sourcing/rfqs', '/sourcing/dashboard', '/purchase-orders', '/service-entries', `/requisitions/${chatPr._id}/messages`, `/requisitions/${chatPr._id}/journey`],
    store: ['/journey', '/grn', '/grn/inventory', '/grn/inventory/near-expiry', '/grn/returns', '/purchase-orders', '/service-entries'],
    finance: ['/journey', '/requisitions', '/invoices', '/purchase-orders/invoiceable', '/treasury/queue', '/treasury/payments', '/purchase-orders', `/requisitions/${chatPr._id}/messages`],
    vendor1: ['/journey', '/sourcing/rfqs', '/vendors/me', '/purchase-orders', '/purchase-orders/invoiceable', '/invoices', '/service-entries', '/grn/returns'],
    auditor: ['/journey', '/requisitions', '/vendors', '/sourcing/rfqs', '/purchase-orders', '/grn', '/service-entries', '/invoices', '/treasury/queue', '/audit/activity', '/admin/users'],
    admin: ['/journey', '/treasury/payments/my-approvals', '/requisitions', '/sourcing/rfqs', '/grn', '/invoices', '/treasury/queue', '/admin/users'],
  };
  for (const [who, paths] of Object.entries(PAGE_CALLS)) {
    const refused: string[] = [];
    for (const path of paths) {
      const r = await call('GET', path, t[who]);
      if (r.status >= 400) refused.push(`${path} ${r.status}`);
    }
    check(`${who}: every page call is allowed`, refused.length === 0, refused);
  }

  // ---- The track only names active roles ------------------------------------------------------
  const MERGED_WORDING = /Quality (Control|inspection)|\bQC\b|Accounts Payable|\bAP\b|Treasury|TREASURY|Liability booked|quarantine/;
  const ACTIVE_OWNERS = ['REQUESTER', 'HOD', 'PROCUREMENT', 'STORE', 'FINANCE', 'AUDITOR', 'ADMIN', 'VENDOR'];
  const allTracks: any[] = [];
  for (const who of accounts) {
    const journey = await journeyFor(who);
    allTracks.push(...journey.tracks);
    const text = JSON.stringify(journey.tracks.map((tr: any) => ({ steps: tr.steps.map((st: any) => st.label), message: tr.message, pendingAt: tr.pendingAt })));
    check(`${who}: the track names no removed department`, !MERGED_WORDING.test(text), text.slice(0, 300));
    check(`${who}: every lock points at an active role`, journey.tracks.every((tr: any) => !tr.pendingAt || ACTIVE_OWNERS.includes(tr.pendingAt.role)), journey.tracks.map((tr: any) => tr.pendingAt?.role));
  }
  const fullTrack = allTracks.find((tr) => tr.steps.some((st: any) => st.label === 'Payment release'));
  const labelsOf = fullTrack.steps.map((st: any) => st.label);
  check('goods receipt and inspection is one step', labelsOf.filter((l: string) => /Goods receipt|inspection/i.test(l)).filter((l: string) => !/Invoice/.test(l)).join() === 'Goods receipt & inspection', labelsOf);
  const financeSteps = fullTrack.steps.filter((st: any) => st.group === 'Finance').map((st: any) => st.label);
  check('invoice checks, tax and payment form one Finance stage', financeSteps[0] === 'Invoice verification & 3-way match' && financeSteps.includes('Tax verification') && financeSteps[financeSteps.length - 1] === 'Payment release', financeSteps);
  const firstFinance = fullTrack.steps.findIndex((st: any) => st.group === 'Finance');
  check('the Finance stage is unbroken', fullTrack.steps.slice(firstFinance, firstFinance + financeSteps.length).every((st: any) => st.group === 'Finance'), labelsOf);

  const trackPo = await acceptedPo('Finance track', 'GOODS', 1, 100);
  await call('POST', '/grn', t.store, grnFor(trackPo.po, { receivedQty: 1, acceptedQty: 1 }));
  const trackStep = async () => (await journeyFor('finance')).tracks.find((tr: any) => tr.reference === trackPo.po.poNumber);
  const trackInvoice = await call('POST', '/invoices', t.vendor1, billOf(trackPo.po, 'GL-TRACK', 1));
  const atMatch = await trackStep();
  check('a matched invoice waits at Finance, ready to book', atMatch.yourAction && atMatch.pendingAt.role === 'FINANCE' && atMatch.steps.find((st: any) => st.state === 'current').detail === 'Matched, ready to book', atMatch);
  await call('POST', `/invoices/${trackInvoice.body._id}/book`, t.finance, { glAccount: '5000' });
  check('booking moves on to tax verification', (await trackStep()).steps.find((st: any) => st.state === 'current').label === 'Tax verification');
  const trackTax = await call('POST', `/treasury/invoices/${trackInvoice.body._id}/verify-tax`, t.finance, { tdsSection: '194Q' });
  const atRelease = await trackStep();
  check('payment release waits at Finance, by name', atRelease.steps.find((st: any) => st.state === 'current').label === 'Payment release' && /Finance \(Farhan/.test(atRelease.message), atRelease);
  check('a payment waits on Finance in the queue too', ((await call('GET', '/treasury/queue', t.finance)).body.awaitingRelease as any[]).find((p) => p._id === trackTax.body.payment._id).pendingAt.role === 'FINANCE');
  check('Finance is told to release the payment', atRelease.yourAction && atRelease.actionLabel === 'Release payment', atRelease);
  check('Finance was told to verify the matched invoice', atMatch.actionLabel === 'Verify invoice', atMatch);

  // ---- "Your action" says what to do; a passive wait is never shown as the user's action ----------------
  const cardFor = async (who: string, reference: string) => ((await journeyFor(who)).tracks as any[]).find((tr) => tr.reference === reference);
  // The dashboard lists a few cards, actions first; a PR's own journey always has its card.
  const journeyCard = async (who: string, prId: string) => (await call('GET', `/requisitions/${prId}/journey`, t[who])).body;
  const labelPr = await approvedPr('Action labels', 'GOODS', 1, 200000);
  const labelRfq = await publishedRfq('Action labels RFQ', labelPr._id);
  const noBids = await journeyCard('procurement', labelPr._id);
  check('bidding open with no bids: Procurement is only waiting for vendor bids', !!noBids && !noBids.yourAction && noBids.actionLabel === undefined && noBids.message === 'Waiting for vendor bids', noBids);
  const labelBid = await placeBid(labelRfq, 'vendor1', 190000);
  const withBids = await journeyCard('procurement', labelPr._id);
  check('bidding open with a bid in: Close bid & select vendor', withBids?.yourAction && withBids.actionLabel === 'Close bid & select vendor', withBids);
  const openBidding = withBids.steps.find((st: any) => st.label === 'Bidding');
  check('while bidding is open the Bidding step shows when it ends', openBidding?.detail === labelRfq.rfqNumber && openBidding.deadline?.label === 'Ends' && new Date(openBidding.deadline.at).getTime() === new Date(labelRfq.closeAt).getTime(), openBidding);
  for (const who of ['requester', 'hod.it', 'finance', 'admin', 'auditor']) {
    const theirs = (await journeyCard(who, labelPr._id))?.steps?.find((st: any) => st.label === 'Bidding');
    check(`${who} sees the same bidding end date`, theirs?.deadline?.label === 'Ends' && theirs.deadline.at === openBidding.deadline.at, theirs);
  }
  const vendorBidding = ((await journeyFor('vendor1')).tracks as any[]).find((tr) => tr.rfqId === labelRfq._id)?.steps.find((st: any) => st.label === 'Bidding closed');
  check('the vendor sees when bidding ends on their card', vendorBidding?.deadline?.label === 'Ends' && vendorBidding.deadline.at === openBidding.deadline.at, vendorBidding);
  check('…and the dashboard card says the same', (await cardFor('procurement', labelPr.prNumber))?.actionLabel === 'Close bid & select vendor');
  const hodDuringBids = await journeyCard('hod.it', labelPr._id);
  check('the HOD does not see Procurement\'s selection as their action', !!hodDuringBids && !hodDuringBids.yourAction && hodDuringBids.actionLabel === undefined, hodDuringBids);
  await call('POST', `/sourcing/rfqs/${labelRfq._id}/close`, t.procurement);
  const afterClose = await journeyCard('procurement', labelPr._id);
  check('bidding closed, no vendor yet: Select vendor', afterClose?.yourAction && afterClose.actionLabel === 'Select vendor', afterClose);
  check('once closed the Bidding step says Closed with its date', afterClose.steps.find((st: any) => st.label === 'Bidding')?.deadline?.label === 'Closed', afterClose.steps.find((st: any) => st.label === 'Bidding'));
  check('…and so does the vendor\'s card', ((await journeyFor('vendor1')).tracks as any[]).find((tr) => tr.rfqId === labelRfq._id)?.steps.find((st: any) => st.label === 'Bidding closed')?.deadline?.label === 'Closed');
  const emptyPr = await approvedPr('No bids label', 'GOODS', 1, 100);
  const emptyRfq = await publishedRfq('No bids label RFQ', emptyPr._id);
  await call('POST', `/sourcing/rfqs/${emptyRfq._id}/close`, t.procurement);
  const noBidCard = await journeyCard('procurement', emptyPr._id);
  check('bidding closed with no bids: No bids received, and nothing to select', !!noBidCard && !noBidCard.yourAction && noBidCard.actionLabel === undefined && noBidCard.message === 'No bids received', noBidCard);
  const labelPo = (await call('POST', `/sourcing/rfqs/${labelRfq._id}/award`, t.procurement, { bidId: labelBid.body._id })).body.po;
  check('(the label PO waits for the HOD)', labelPo?.status === 'PENDING_APPROVAL', labelPo);
  const hodPoCard = await cardFor('hod.it', labelPo.poNumber);
  check('the HOD is told to approve the PO', hodPoCard?.yourAction && hodPoCard.actionLabel === 'Approve PO', hodPoCard);
  const procPoCard = await journeyCard('procurement', labelPr._id);
  check('Procurement waits on the HOD for that PO', !!procPoCard && !procPoCard.yourAction && /HOD/.test(procPoCard.message), procPoCard);

  const toApprove = await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Approve me label', priority: 'LOW', items: [{ description: 'Gauze roll', quantity: 1, uom: 'EA', estimatedUnitPrice: 50 }] });
  const hodPrCard = await cardFor('hod.it', toApprove.body.prNumber);
  check('the HOD is told to approve the PR', hodPrCard?.yourAction && hodPrCard.actionLabel === 'Approve PR', hodPrCard);
  const requesterPrCard = await cardFor('requester', toApprove.body.prNumber);
  check('the requester waits for the HOD instead', !!requesterPrCard && !requesterPrCard.yourAction && /HOD/.test(requesterPrCard.message), requesterPrCard);

  const bidRfq = await publishedRfq('Bid label RFQ', (await approvedPr('Bid label', 'GOODS', 1, 100))._id);
  const vendorBidCard = ((await journeyFor('vendor2')).tracks as any[]).find((tr) => tr.rfqId === bidRfq._id);
  check('a vendor with an open RFQ is told to submit a bid', vendorBidCard?.yourAction && vendorBidCard.actionLabel === 'Submit bid', vendorBidCard);
  const grnLabel = await acceptedPo('GRN label', 'GOODS', 1, 100);
  const grnLabelPo = grnLabel.po;
  const storeWaitsInvoice = await cardFor('store', grnLabelPo.poNumber);
  check('the Store waits for the vendor invoice first', !!storeWaitsInvoice && !storeWaitsInvoice.yourAction && /vendor/i.test(storeWaitsInvoice.message), storeWaitsInvoice);
  check('the vendor is told to submit the invoice', (await cardFor('vendor1', grnLabelPo.poNumber))?.actionLabel === 'Submit invoice');
  await call('POST', '/invoices', t.vendor1, billOf(grnLabelPo, 'GRN-LABEL-1', 1));
  const storeLabelCard = await cardFor('store', grnLabelPo.poNumber);
  check('the Store is told to record the GRN', storeLabelCard?.yourAction && storeLabelCard.actionLabel === 'Record GRN', storeLabelCard);
  const financeWaitsGrn = await journeyCard('finance', grnLabel.pr._id);
  check('Finance waits for the GRN instead', !!financeWaitsGrn && !financeWaitsGrn.yourAction && /Store/.test(financeWaitsGrn.message), financeWaitsGrn);

  // ---- Vendor invoice before the GRN, per PO, with GRN photos ------------------------------------------
  const isoA = await acceptedPo('Isolation A', 'GOODS', 3, 100);
  const poA = isoA.po;
  const poB = (await acceptedPo('Isolation B', 'GOODS', 5, 200)).po;
  const rowsFor = async (who: string) => (await call('GET', '/purchase-orders', t[who])).body as any[];
  const rowOf = (rows: any[], po: any) => rows.find((r) => r._id === po._id);
  let vendorRows = await rowsFor('vendor1');
  check('each issued PO offers its own Submit Invoice, with its own open quantities', rowOf(vendorRows, poA)?.canInvoice && rowOf(vendorRows, poB)?.canInvoice && rowOf(vendorRows, poA).items[0].openToInvoiceQty === 3 && rowOf(vendorRows, poB).items[0].openToInvoiceQty === 5, [rowOf(vendorRows, poA)?.items, rowOf(vendorRows, poB)?.items]);
  check('nothing to receive before the vendor invoices', !rowOf(await rowsFor('store'), poA)?.invoiceToReceive && !rowOf(await rowsFor('store'), poB)?.invoiceToReceive);
  check('boxes on paperwork must be a whole number of 0 or more', (await call('POST', '/invoices', t.vendor1, { ...billOf(poA, 'ISO-A-BAD', 3), boxesOnPaperwork: -1 })).status === 422);
  const invA = await call('POST', '/invoices', t.vendor1, { ...billOf(poA, 'ISO-A-1', 3), boxesOnPaperwork: 4 });
  check('the invoice keeps the boxes on its paperwork', invA.body.boxesOnPaperwork === 4, invA.body.boxesOnPaperwork);
  check('the vendor invoices PO A before any GRN; it waits at the Store', invA.status === 201 && invA.body.match.status === 'PENDING', invA.body);
  check('the invoice list shows it pending at the Store', ((await call('GET', '/invoices', t.vendor1)).body as any[]).find((i) => i._id === invA.body._id)?.pendingAt?.role === 'STORE');
  vendorRows = await rowsFor('vendor1');
  check('PO A has nothing left to invoice; PO B still does', !rowOf(vendorRows, poA).canInvoice && rowOf(vendorRows, poB).canInvoice && rowOf(vendorRows, poB).items[0].openToInvoiceQty === 5, [rowOf(vendorRows, poA).canInvoice, rowOf(vendorRows, poB).canInvoice]);
  let storeRows = await rowsFor('store');
  check('the Store receives PO A against its own invoice, and nothing yet on PO B', rowOf(storeRows, poA)?.invoiceToReceive?.invoiceNumber === 'ISO-A-1' && rowOf(storeRows, poA).invoiceToReceive.items[0].quantity === 3 && rowOf(storeRows, poA).invoiceToReceive.items[0].poItem === poA.items[0]._id && !rowOf(storeRows, poB).invoiceToReceive, [rowOf(storeRows, poA)?.invoiceToReceive, rowOf(storeRows, poB)?.invoiceToReceive]);
  const invB = await call('POST', '/invoices', t.vendor1, { ...billOf(poB, 'ISO-B-1', 5), boxesOnPaperwork: 7 });
  storeRows = await rowsFor('store');
  check('each PO\'s GRN starts from its own invoice\'s boxes: A 4, B 7', rowOf(storeRows, poA).invoiceToReceive.boxesOnPaperwork === 4 && rowOf(storeRows, poB).invoiceToReceive.boxesOnPaperwork === 7, [rowOf(storeRows, poA).invoiceToReceive, rowOf(storeRows, poB).invoiceToReceive]);
  const viewA = rowOf(storeRows, poA).invoices;
  const viewB = rowOf(storeRows, poB).invoices;
  check('View Invoice on PO A shows only PO A\'s bill', viewA?.length === 1 && viewA[0].invoiceNumber === 'ISO-A-1' && viewA[0].boxesOnPaperwork === 4 && viewA[0].items.length === 1 && viewA[0].items[0].quantity === 3 && viewA[0].items[0].unitPrice === 100 && viewA[0].items[0].taxRate === 18 && viewA[0].subtotal === 300 && viewA[0].gstAmount === 54 && viewA[0].total === 354 && !!viewA[0].internalRef && !!viewA[0].invoiceDate && !!viewA[0].status, viewA);
  check('View Invoice on PO B shows only PO B\'s bill', viewB?.length === 1 && viewB[0].invoiceNumber === 'ISO-B-1' && viewB[0].boxesOnPaperwork === 7 && viewB[0].total === 1180, viewB);
  check('only the Store gets the invoice view on PO rows', rowOf(await rowsFor('vendor1'), poA).invoices === undefined && rowOf(await rowsFor('finance'), poA).invoices === undefined);
  check('the Store still has no Invoices tab access', (await call('GET', '/invoices', t.store)).status === 403);
  check('each PO keeps its own invoice: A with ISO-A-1, B with ISO-B-1', rowOf(storeRows, poA).invoiceToReceive.invoiceNumber === 'ISO-A-1' && rowOf(storeRows, poB).invoiceToReceive.invoiceNumber === 'ISO-B-1' && rowOf(storeRows, poB).invoiceToReceive.items[0].quantity === 5 && rowOf(storeRows, poB).invoiceToReceive.items[0].poItem === poB.items[0]._id, [rowOf(storeRows, poA).invoiceToReceive, rowOf(storeRows, poB).invoiceToReceive]);
  check('the Store is told to record each GRN', (await cardFor('store', poA.poNumber))?.actionLabel === 'Record GRN' && (await cardFor('store', poB.poNumber))?.actionLabel === 'Record GRN');

  const PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  check('a GRN photo must be an image', (await call('POST', '/grn', t.store, { ...grnFor(poA, { receivedQty: 3, acceptedQty: 3 }, 'ISO-A-1'), photos: ['data:text/html;base64,PGI+aGk8L2I+'] })).status === 422);
  const grnA = await call('POST', '/grn', t.store, { ...grnFor(poA, { receivedQty: 3, acceptedQty: 3 }, 'ISO-A-1'), photos: [PHOTO, PHOTO.replace('image/png', 'image/jpeg')] });
  check('the GRN keeps its photos', grnA.status === 201 && grnA.body.photos.length === 2 && grnA.body.photos[0] === PHOTO, grnA.body.photos?.length);
  check('the recorded GRN shows its photos to the Store and the Auditor', ((await call('GET', '/grn', t.store)).body as any[]).find((g) => g._id === grnA.body._id)?.photos.length === 2 && ((await call('GET', '/grn', t.auditor)).body as any[]).find((g) => g._id === grnA.body._id)?.photos.length === 2);
  check('a GRN without photos still works and has none', (await call('GET', '/grn', t.store)).body.every((g: any) => Array.isArray(g.photos)));
  check('the GRN on PO A matches its waiting invoice by itself', (await call('GET', `/invoices/${invA.body._id}`, t.finance)).body.status === 'MATCHED');
  check('…and leaves PO B\'s invoice waiting', (await call('GET', `/invoices/${invB.body._id}`, t.finance)).body.match.status === 'PENDING');
  storeRows = await rowsFor('store');
  check('PO A has nothing left to receive; PO B still has its own', !rowOf(storeRows, poA)?.invoiceToReceive && rowOf(storeRows, poB).invoiceToReceive.invoiceNumber === 'ISO-B-1', [rowOf(storeRows, poA)?.invoiceToReceive, rowOf(storeRows, poB)?.invoiceToReceive]);
  check('after the GRN, PO A\'s invoice can still be viewed', rowOf(storeRows, poA).invoices?.[0]?.invoiceNumber === 'ISO-A-1', rowOf(storeRows, poA).invoices);
  const grnBPartial = await call('POST', '/grn', t.store, grnFor(poB, { receivedQty: 2, acceptedQty: 2, shortageReason: 'Balance to follow' }, 'ISO-B-1'));
  check('a partial receipt leaves the rest of the invoice to receive', grnBPartial.status === 201 && rowOf(await rowsFor('store'), poB).invoiceToReceive.items[0].quantity === 3, rowOf(await rowsFor('store'), poB)?.invoiceToReceive);

  // Every role: an action card has an instruction, never a bare step name; any other card has none.
  const BARE_STEPS = ['Bidding', 'Bidding closed', 'Closed', 'Short-closed', 'PR raised', 'RFQ published', 'Vendor selected', 'PO generated', 'Goods receipt & inspection', 'Invoice', 'RFQ received'];
  for (const who of accounts) {
    const tracks = (await journeyFor(who)).tracks as any[];
    check(`${who}: every "Your action" names what to do, and only action cards have one`, tracks.every((tr) => (tr.yourAction ? typeof tr.actionLabel === 'string' && !BARE_STEPS.includes(tr.actionLabel) : tr.actionLabel === undefined)), tracks.map((tr) => [tr.reference, tr.yourAction, tr.actionLabel]));
  }

  // An old record naming a merged role, before the migration has moved it, still points at the role doing that work now.
  const oldStep = await acceptedPo('Old approval record', 'GOODS', 1, 100);
  await mongoose.connection.collection('purchaseorders').updateOne(
    { _id: new mongoose.Types.ObjectId(oldStep.po._id) },
    { $set: { status: 'PENDING_APPROVAL', approvals: [{ level: 1, role: 'TREASURY', status: 'PENDING' }] } },
  );
  const oldRow = ((await call('GET', '/purchase-orders', t.store)).body as any[]).find((p) => p._id === oldStep.po._id);
  check('an old pending step on a merged role shows as Finance', oldRow.pendingAt.role === 'FINANCE' && !/Treasury/.test(oldRow.pendingAt.label), oldRow.pendingAt);
  const oldTrack = (await journeyFor('finance')).tracks.find((tr: any) => tr.reference === oldStep.po.poNumber);
  check('and on the track', !oldTrack || (oldTrack.pendingAt.role === 'FINANCE' && !/Treasury/.test(oldTrack.message)), oldTrack);
  await mongoose.connection.collection('purchaseorders').updateOne({ _id: new mongoose.Types.ObjectId(oldStep.po._id) }, { $set: { status: 'CANCELLED', approvals: [] } });

  // ---- Merging QC, AP and Treasury into an existing database ---------------------------------
  const { consolidateRoles } = await import('../src/seed/consolidateRoles');
  const users = mongoose.connection.collection('users');
  const legacyPo = await acceptedPo('Legacy quarantine', 'BATCH', 5, 10);
  const legacyGrn = await call('POST', '/grn', t.store, grnFor(legacyPo.po, { receivedQty: 5, acceptedQty: 2, qualityStatus: 'DAMAGED', rejectionReason: 'Three crushed', batchNumber: 'OK-1', expiryDate: days(50) }));
  const legacyGrn2 = await call('POST', '/grn', t.store, grnFor(legacyPo.po, { receivedQty: 3, acceptedQty: 3, batchNumber: 'OLD-1', expiryDate: days(50) }, 'CH-LEG2'));
  const legacyId = new mongoose.Types.ObjectId();
  const treasuryPay = (await stagedPayment('Legacy treasury')).payment;
  await mongoose.connection.collection('payments').updateOne({ _id: new mongoose.Types.ObjectId(treasuryPay._id) }, { $set: { status: 'RELEASED', releasedBy: legacyId, utr: 'OLD' } });
  await users.dropIndex('single_master_account');
  await users.insertMany([
    { _id: legacyId, name: 'Tara Treasury', email: 'tara@legacy.test', password: 'x', role: 'TREASURY', isActive: true, doaLimit: 0 },
    { name: 'Anita AP', email: 'anita@legacy.test', password: 'x', role: 'AP', isActive: true, doaLimit: 0 },
    { name: 'Qasim Quality', email: 'qasim@legacy.test', password: 'x', role: 'QC', isActive: true, doaLimit: 0 },
  ]);
  await users.createIndex({ role: 1 }, { unique: true, name: 'single_master_account', partialFilterExpression: { role: { $in: ['ADMIN', 'AUDITOR', 'FINANCE', 'TREASURY', 'STORE', 'AP'] } } });
  const inspections = mongoose.connection.collection('qcinspections');
  const inspectionFor = (grn: any, expiryDate: Date) => ({
    inspectionNumber: `QC-L-${grn.grnNumber}`, grn: new mongoose.Types.ObjectId(grn._id), grnLine: new mongoose.Types.ObjectId(grn.items[0]._id), purchaseOrder: new mongoose.Types.ObjectId(legacyPo.po._id), poItem: new mongoose.Types.ObjectId(legacyPo.po.items[0]._id), vendor: new mongoose.Types.ObjectId(legacyPo.po.vendor), warehouse: 'LEGACY-WH', description: 'Legacy quarantine', batchNumber: grn.items[0].batchNumber, expiryDate, serialNumbers: [], quantity: grn.items[0].acceptedQty, status: 'PENDING', releasedQty: 0, rejectedQty: 0, receivedBy: legacyId,
  });
  await inspections.insertMany([inspectionFor(legacyGrn.body, new Date(Date.now() + 864e5)), inspectionFor(legacyGrn2.body, new Date(Date.now() - 864e5))]);
  const legacyRule = await mongoose.connection.collection('doarules').insertOne({ name: 'Legacy chain', documentType: 'PO', minAmount: 999_000_000, maxAmount: null, isActive: true, levels: [{ level: 1, role: 'AP' }, { level: 2, role: 'TREASURY' }, { level: 3, role: 'FINANCE' }] });
  await mongoose.connection.collection('purchaseorders').updateOne({ _id: new mongoose.Types.ObjectId(legacyPo.po._id) }, { $push: { approvals: { $each: [{ level: 8, role: 'AP', status: 'APPROVED' }, { level: 9, role: 'TREASURY', status: 'PENDING' }] } } as any });
  const legacyStockBefore = ((await call('GET', '/grn/inventory?warehouse=LEGACY-WH', t.store)).body as any[]).length;

  await consolidateRoles();
  await consolidateRoles(); // safe to repeat
  check('merged accounts are removed', (await users.countDocuments({ role: { $in: ['QC', 'AP', 'TREASURY'] } })) === 0);
  check('other accounts are untouched', (await users.countDocuments({ email: { $in: ['finance@p2p.local', 'store@p2p.local', 'requester@p2p.local', 'hod.it@p2p.local', 'procurement@p2p.local', 'auditor@p2p.local', 'admin@p2p.local', 'vendor1@p2p.local'] } })) === 8);

  const removedLogs = (await call('GET', '/audit/activity', t.auditor)).body as any[];
  check('each removal is in the audit trail, once', ['tara@legacy.test', 'anita@legacy.test', 'qasim@legacy.test'].every((email) => removedLogs.filter((l) => l.actorEmail === email && l.action === 'role-consolidation.account-removed').length === 1), removedLogs.slice(0, 3));
  check('a payment keeps who released it', ((await call('GET', '/audit/compliance', t.auditor)).body.payments as any[]).find((p) => p._id === treasuryPay._id).releasedByName === 'Tara Treasury (TREASURY)');
  const legacyStock = ((await call('GET', '/grn/inventory?warehouse=LEGACY-WH', t.store)).body as any[])[0];
  check('goods left in quarantine are settled once, only the current ones in stock', legacyStockBefore === 0 && legacyStock?.quantity === 2 && (await inspections.countDocuments({ status: 'PENDING' })) === 0, legacyStock);
  const legacyAfter = (await call('GET', `/purchase-orders/${legacyPo.po._id}`, t.procurement)).body;
  check('expired goods left in quarantine reopen on the PO', legacyAfter.items[0].receivedQty === 2, legacyAfter.items[0]);
  check('a pending step on a merged role moves to Finance', legacyAfter.approvals.some((a: any) => a.level === 9 && a.role === 'FINANCE'), legacyAfter.approvals);
  check('a past approval keeps the role that gave it', legacyAfter.approvals.some((a: any) => a.level === 8 && a.role === 'AP'), legacyAfter.approvals);
  check('a PO with a merged role in its history can still be changed', (await call('POST', '/grn', t.store, grnFor(legacyPo.po, { receivedQty: 3, acceptedQty: 3, batchNumber: 'NEW-1', expiryDate: days(50) }, 'CH-LEG3'))).status === 201);
  check('a rule on merged roles moves to Finance, once', JSON.stringify((await mongoose.connection.collection('doarules').findOne({ _id: legacyRule.insertedId }))!.levels.map((l: any) => l.role)) === '["FINANCE"]');
  const accountIndex = (await users.indexes()).find((i) => i.name === 'single_master_account');
  await User.createIndexes();
  const newIndex = (await users.indexes()).find((i) => i.name === 'single_master_account');
  check('the account index no longer names merged roles', !accountIndex && JSON.stringify(newIndex?.partialFilterExpression).includes('FINANCE') && !/TREASURY|"AP"/.test(JSON.stringify(newIndex?.partialFilterExpression)), newIndex);
  // Phase 129: start-up data steps run once per database; a step whose marker is gone runs again, alone
  {
    const { runMigrations, MIGRATION_MARKERS } = await import('../src/seed/migrate');
    await runMigrations();
    const second = await runMigrations();
    check('migrations: a second start runs no one-time step again', second.length === 0, second);
    await mongoose.connection.collection(MIGRATION_MARKERS).deleteOne({ _id: '2026-rank-by-lowest-price' as any });
    const rerun = await runMigrations();
    check('migrations: a step without its marker runs again, and only that one', rerun.join() === '2026-rank-by-lowest-price', rerun);
    check('migrations: every one-time step has its marker', (await mongoose.connection.collection(MIGRATION_MARKERS).countDocuments()) >= 7);
  }
  let storeStillSingle = false;
  try {
    await User.create({ name: 'Direct Two', email: 'direct2@test.local', password: PASSWORD, role: 'FINANCE' });
  } catch (err) {
    storeStillSingle = (err as { code?: number }).code === 11000;
  }
  check('Finance stays a single account', storeStillSingle);

  // ---- Admin > Settings: Google connections, encrypted tokens and known addresses --------------------
  {
    const { setGoogleGateway, GOOGLE_SCOPES, GoogleError } = await import('../src/services/googleGateway.service');
    const { resetDriveCache, resetAccessCache } = await import('../src/services/integrations.service');
    const { IntegrationSettings } = await import('../src/models/IntegrationSettings');
    const { AuditLog } = await import('../src/models/AuditLog');
    const { encryptSecret, decryptSecret } = await import('../src/utils/secretBox');
    type Kind = 'gmail' | 'drive';

    // Who may open it
    for (const who of ['auditor', 'requester', 'procurement', 'finance', 'store', 'vendor1']) {
      check(`settings: ${who} is refused`, (await call('GET', '/admin/settings/integrations', t[who])).status === 403);
    }
    check('settings: signed-out request is refused', (await call('GET', '/admin/settings/integrations')).status === 401);
    check('settings: auditor cannot save addresses', (await call('PUT', '/admin/settings/known-addresses', t.auditor, { addresses: [] })).status === 403);
    check('settings: auditor cannot start a connection', (await call('GET', '/admin/integrations/gmail/connect', t.auditor)).status === 403);

    // Not set up yet: reported by key name only, and nothing can start
    Object.assign(env, { googleClientId: undefined, googleClientSecret: undefined, integrationEncryptionKey: undefined });
    const bare = await call('GET', '/admin/settings/integrations', t.admin);
    check('settings: missing configuration is named', bare.status === 200 && bare.body.configured === false && ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'INTEGRATION_ENCRYPTION_KEY'].every((k) => bare.body.missingConfig.includes(k)), bare.body);
    check('settings: connect is refused until configured', (await call('GET', '/admin/integrations/gmail/connect', t.admin)).status === 400);

    // A fake Google, so no request leaves this machine
    const fake = {
      calls: { accessToken: 0, driveEmail: 0, revoked: [] as string[], savedFolderIds: [] as (string | undefined)[] },
      flags: { reauth: false, noRefresh: false, dropScope: false, driveEmail: 'drive@hospital.test' },
      isConfigured: () => true,
      authUrl: (kind: Kind, state: string) => `https://accounts.example/consent?kind=${kind}&state=${encodeURIComponent(state)}`,
      exchangeCode: async (kind: Kind, code: string) => ({
        refreshToken: fake.flags.noRefresh ? undefined : `fake-refresh-token-${kind}-${code}`,
        accessToken: 'fake-access',
        scopes: fake.flags.dropScope ? GOOGLE_SCOPES[kind].slice(0, -1) : GOOGLE_SCOPES[kind],
      }),
      accessToken: async () => {
        fake.calls.accessToken += 1;
        if (fake.flags.reauth) throw new GoogleError('invalid_grant');
        return 'fake-access';
      },
      gmailAddress: async () => 'office@hospital.test',
      driveAccountEmail: async () => {
        fake.calls.driveEmail += 1;
        return fake.flags.driveEmail;
      },
      ensureFolder: async (_token: string, name: string, savedId?: string) => {
        fake.calls.savedFolderIds.push(savedId);
        return { id: savedId ?? `folder-${fake.calls.savedFolderIds.length}`, name };
      },
      revoke: async (token: string) => {
        fake.calls.revoked.push(token);
      },
      // A tiny Gmail: inbound messages with a change history, sent mail, attachments; and a tiny Drive.
      mail: { messages: new Map<string, any>(), historyId: 100, history: [] as { id: number; msgId: string; relabelled?: boolean }[], sent: [] as { mime: string; threadId?: string }[], gets: 0, attachmentBytes: new Map<string, Buffer>() },
      files: new Map<string, { name: string; mimeType: string; data: Buffer }>(),
      mailFlags: { historyExpired: false, sendFail: false, uploadFail: false },
      gmailProfile: async () => ({ email: 'office@hospital.test', historyId: String(fake.mail.historyId) }),
      listMessages: async (_token: string, query: string) => ({ ids: [...fake.mail.messages.values()].filter((m) => !m.labelIds.includes('SENT') && (!/(^| )in:spam\b/.test(query) || m.labelIds.includes('SPAM'))).sort((x, y) => Number(y.internalDate) - Number(x.internalDate)).map((m) => m.id as string) }),
      listHistory: async (_token: string, start: string) => {
        if (fake.mailFlags.historyExpired) throw new GoogleError('history_expired');
        const changes = fake.mail.history.filter((h) => h.id > Number(start));
        return { ids: [...new Set(changes.map((h) => h.msgId))], relabelled: changes.filter((h) => h.relabelled).map((h) => h.msgId), historyId: String(fake.mail.historyId) };
      },
      getMessage: async (_token: string, id: string) => {
        fake.mail.gets += 1;
        const message = fake.mail.messages.get(id);
        if (!message) throw new GoogleError('http_404');
        return message;
      },
      getAttachment: async (_token: string, _messageId: string, attachmentId: string) => fake.mail.attachmentBytes.get(attachmentId) ?? Buffer.from(`bytes of ${attachmentId}`),
      sendMessage: async (_token: string, mime: string, threadId?: string) => {
        if (fake.mailFlags.sendFail) throw new GoogleError('http_500');
        const id = `sent-${fake.mail.sent.length + 1}`;
        const thread = threadId ?? `thread-${id}`;
        fake.mail.sent.push({ mime, threadId });
        fake.mail.messages.set(id, { id, threadId: thread, labelIds: ['SENT'], internalDate: String(Date.now()), payload: { headers: [{ name: 'Message-ID', value: `<${id}@mail.gmail.com>` }] } });
        return { id, threadId: thread };
      },
      uploadFile: async (_token: string, _folderId: string, file: { name: string; mimeType: string; data: Buffer }) => {
        if (fake.mailFlags.uploadFail) throw new GoogleError('http_503');
        const id = `drive-file-${fake.files.size + 1}`;
        fake.files.set(id, file);
        return { id };
      },
      downloadFile: async (_token: string, id: string) => {
        const file = fake.files.get(id);
        if (!file) throw new GoogleError('http_404');
        return { data: file.data, mimeType: file.mimeType };
      },
    };
    setGoogleGateway(fake);
    Object.assign(env, { googleClientId: 'test-client', googleClientSecret: 'test-secret', integrationEncryptionKey: 'ab'.repeat(32) });

    const consentState = async (kind: Kind) => new URL((await call('GET', `/admin/integrations/${kind}/connect`, t.admin)).body.url).searchParams.get('state')!;
    const rawCallback = async (kind: Kind, query: Record<string, string>) => {
      const res = await fetch(`${base}/admin/integrations/${kind}/callback?${new URLSearchParams(query)}`, { redirect: 'manual' });
      return { status: res.status, result: new URL(res.headers.get('location') ?? '/', 'http://x').searchParams.get('result') };
    };
    const status = async () => (await call('GET', '/admin/settings/integrations', t.admin)).body;

    // Gmail: consent, single-use state, encrypted storage
    const configured = await status();
    check('settings: configured once the keys are present', configured.configured === true && configured.gmail.connected === false && configured.drive.connected === false, configured);
    const state1 = await consentState('gmail');
    check('settings: a consent state is not a login token', (await call('GET', '/auth/me', state1)).status === 401);
    check('settings: a tampered state is refused', (await rawCallback('gmail', { code: 'c1', state: `${state1}x` })).result === 'invalid_state');
    const driveState = await consentState('drive');
    check('settings: a drive state cannot finish a gmail connection', (await rawCallback('gmail', { code: 'c1', state: driveState })).result === 'invalid_state');
    const done = await rawCallback('gmail', { code: 'c1', state: state1 });
    check('settings: callback needs no sign-in and redirects with the outcome', done.status === 302 && done.result === 'connected', done);
    check('settings: a used state cannot be replayed', (await rawCallback('gmail', { code: 'c1', state: state1 })).result === 'invalid_state');

    const afterGmail = await status();
    check('settings: gmail shows its account', afterGmail.gmail.connected && afterGmail.gmail.email === 'office@hospital.test' && afterGmail.gmail.pushStatus === 'NOT_STARTED' && !afterGmail.gmail.lastCheckedAt, afterGmail.gmail);
    check('settings: no token or encrypted field is ever returned', !/fake-refresh-token|Encrypted|refresh/i.test(JSON.stringify(afterGmail)), afterGmail);
    const stored = await IntegrationSettings.findOne({ key: 'default' }).select('+gmailRefreshTokenEncrypted');
    check('settings: the token is stored encrypted, not as text', !!stored?.gmailRefreshTokenEncrypted?.startsWith('v1:') && !stored.gmailRefreshTokenEncrypted.includes('fake-refresh-token'));
    check('settings: the token decrypts only for its own field', decryptSecret(stored!.gmailRefreshTokenEncrypted!, 'gmailRefreshTokenEncrypted') === 'fake-refresh-token-gmail-c1');
    check('settings: the token is not selected by default', (await IntegrationSettings.findOne({ key: 'default' }))?.gmailRefreshTokenEncrypted === undefined);
    const sealed = encryptSecret('hello', 'field-a');
    check('settings: encryption round-trips and uses a fresh IV each time', decryptSecret(sealed, 'field-a') === 'hello' && sealed !== encryptSecret('hello', 'field-a'));
    check('settings: a ciphertext fails under another field name', (() => { try { decryptSecret(sealed, 'field-b'); return false; } catch { return true; } })());
    check('settings: an altered ciphertext fails', (() => { try { decryptSecret(`${sealed.slice(0, -2)}AA`, 'field-a'); return false; } catch { return true; } })());

    // Check now: a real connection test, and an honest timestamp
    const checked = await call('POST', '/admin/integrations/gmail/check-now', t.admin);
    check('settings: check now confirms the connection and records the time', checked.status === 200 && !!checked.body.gmail.lastCheckedAt && fake.calls.accessToken === 1, checked.body);
    await call('POST', '/admin/integrations/gmail/check-now', t.admin);
    check('settings: repeated check now within seconds does not call Google again', fake.calls.accessToken === 1);
    check('settings: check now is a real sync', checked.body.sync?.status === 'synced' && !!checked.body.gmail.lastSyncAt, checked.body.sync);
    await IntegrationSettings.updateOne({ key: 'default' }, { $unset: { gmailLastCheckedAt: '', gmailLastSyncAt: '' } });
    resetAccessCache();
    fake.flags.reauth = true;
    const revoked = await call('POST', '/admin/integrations/gmail/check-now', t.admin);
    check('settings: a revoked connection asks for a reconnect', revoked.status === 409 && /Reconnect Gmail/.test(revoked.body.message) && (await status()).gmail.needsReconnect === true, revoked.body);
    fake.flags.reauth = false;
    const reconnected = await rawCallback('gmail', { code: 'c2', state: await consentState('gmail') });
    check('settings: reconnecting clears the warning', reconnected.result === 'connected' && (await status()).gmail.needsReconnect === false);

    // What Google can return that must not be saved
    fake.flags.noRefresh = true;
    check('settings: no refresh token is not saved over a good one', (await rawCallback('gmail', { code: 'c3', state: await consentState('gmail') })).result === 'no_refresh_token' && (await status()).gmail.connected === true);
    fake.flags.noRefresh = false;
    fake.flags.dropScope = true;
    check('settings: a missing permission is refused', (await rawCallback('gmail', { code: 'c4', state: await consentState('gmail') })).result === 'missing_scopes');
    fake.flags.dropScope = false;
    check('settings: declining on Google changes nothing', (await rawCallback('gmail', { error: 'access_denied', state: await consentState('gmail') })).result === 'denied' && (await status()).gmail.connected === true);

    // Drive: folder, cached account lookup, revoked token
    check('settings: drive connects and makes its folder', (await rawCallback('drive', { code: 'd1', state: driveState })).result === 'connected' && fake.calls.savedFolderIds.length === 1);
    fake.calls.driveEmail = 0;
    resetDriveCache();
    const driveA = await status();
    await status();
    check('settings: drive shows its account and the lookup is cached', driveA.drive.email === 'drive@hospital.test' && driveA.drive.folderName === 'Pulse Save Documents' && fake.calls.driveEmail === 1, driveA.drive);
    await rawCallback('drive', { code: 'd2', state: await consentState('drive') });
    check('settings: the same account keeps its folder', fake.calls.savedFolderIds[1] === 'folder-1');
    fake.flags.driveEmail = 'other@hospital.test';
    await rawCallback('drive', { code: 'd3', state: await consentState('drive') });
    check('settings: a different account gets its own folder', fake.calls.savedFolderIds[2] === undefined);
    fake.flags.reauth = true;
    resetDriveCache();
    check('settings: a revoked drive token shows a reconnect', (await status()).drive.needsReconnect === true);
    fake.flags.reauth = false;

    // ---- Mail: Gmail sync, matching, the Mailbox, classification, workflow emails and Drive storage ----------
    {
      const { EmailMessage } = await import('../src/models/EmailMessage');
      const { GoodsReceipt } = await import('../src/models/GoodsReceipt');
      const { Vendor } = await import('../src/models/Vendor');
      const { setGeminiClient } = await import('../src/services/mailClassify.service');
      const { buildMime, notifyRecord, drainOutbox, setSkipReservedAddresses, isReservedAddress, footerFor, backfillRecipientUserIds } = await import('../src/services/notify.service');
      // The fake Gmail stands in for real delivery, so the demo addresses (@p2p.local) are treated as real here;
      // the reserved-address check has its own tests below.
      setSkipReservedAddresses(false);
      const { attachEmails } = await import('../src/services/journey.service');
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const b64 = (text: string) => Buffer.from(text).toString('base64url');
      const raw = async (path: string, token?: string) => {
        const res = await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        return { status: res.status, type: res.headers.get('content-type') ?? '', disposition: res.headers.get('content-disposition') ?? '', bytes: Buffer.from(await res.arrayBuffer()) };
      };
      let delivered = 0;
      /** Puts a message in the fake Gmail inbox and its change history. */
      const deliver = (m: { from: string; to?: string; cc?: string; subject: string; body: string; verified?: boolean; inReplyTo?: string; threadId?: string; attachments?: { filename: string; mimeType: string; size: number }[]; labels?: string[]; headers?: Record<string, string>; internalDate?: number }) => {
        delivered += 1;
        const id = `in-${delivered}`;
        const email = m.from.match(/[^<\s]+@[^>\s]+/)![0];
        const domain = email.split('@')[1];
        const headers = [
          { name: 'From', value: m.from },
          { name: 'To', value: m.to ?? 'office@hospital.test' },
          ...(m.cc ? [{ name: 'Cc', value: m.cc }] : []),
          { name: 'Subject', value: m.subject },
          { name: 'Message-ID', value: `<${id}@sender.test>` },
          ...(m.inReplyTo ? [{ name: 'In-Reply-To', value: m.inReplyTo }, { name: 'References', value: m.inReplyTo }] : []),
          // A forged result lower down must never count: only Google's own (the first) is read.
          { name: 'Authentication-Results', value: m.verified ? `mx.google.com; dkim=pass header.i=@${domain}; spf=pass smtp.mailfrom=${email}; dmarc=pass header.from=${domain}` : `mx.google.com; spf=softfail smtp.mailfrom=${domain}; dmarc=fail` },
          { name: 'Authentication-Results', value: `evil.test; dmarc=pass header.from=${domain}` },
          ...Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })),
        ];
        const parts = [
          { mimeType: 'text/plain', body: { data: b64(m.body), size: m.body.length } },
          ...(m.attachments ?? []).map((a, i) => ({ mimeType: a.mimeType, filename: a.filename, body: { attachmentId: `${id}-att-${i}`, size: a.size } })),
        ];
        fake.mail.messages.set(id, { id, threadId: m.threadId ?? `thread-${id}`, labelIds: m.labels ?? ['INBOX'], snippet: m.body.slice(0, 80), internalDate: String(m.internalDate ?? Date.now() + delivered), payload: { mimeType: 'multipart/mixed', headers, parts } });
        fake.mail.historyId += 1;
        fake.mail.history.push({ id: fake.mail.historyId, msgId: id });
        return id;
      };
      const sync = async (who = 'procurement') => {
        await IntegrationSettings.updateOne({ key: 'default' }, { $unset: { gmailLastSyncAt: '' } });
        return call('POST', '/mail/sync', t[who]);
      };
      const saved = (gmailId: string) => EmailMessage.findOne({ gmailId });
      /** Waits until workflow emails started after a response have been queued and sent. */
      const settled = async () => {
        await sleep(300);
        for (let i = 0; i < 50; i++) {
          if (!(await EmailMessage.countDocuments({ direction: 'OUT', sendStatus: { $in: ['QUEUED', 'SENDING'] } }))) return true;
          await sleep(100);
        }
        return false;
      };

      const vendor1 = (await call('GET', '/auth/me', t.vendor1)).body.vendor._id as string;
      const vendor2 = (await call('GET', '/auth/me', t.vendor2)).body.vendor._id as string;
      const vendor1Email = (await Vendor.findById(vendor1))!.email;
      const gemini = { calls: [] as { subject: string }[], fail: false, category: 'QUERY' as import('../src/models/EmailMessage').MailCategory };
      setGeminiClient({
        isConfigured: () => true,
        classify: async (input) => {
          gemini.calls.push(input);
          if (gemini.fail) throw new Error('gemini_500');
          return { category: gemini.category, documentNumbers: [po.poNumber, 'PO-1999-99999'], summary: 'The sender asks about a delivery date.' };
        },
      });

      // Who has a Mailbox
      for (const who of ['vendor1', 'vendor2']) check(`mail: ${who} has no mailbox`, (await call('GET', '/mail', t[who])).status === 403);
      for (const who of ['procurement', 'finance', 'store', 'auditor', 'admin', 'requester', 'hod.it']) check(`mail: ${who} can open the mailbox`, (await call('GET', '/mail', t[who])).status === 200);
      check('mail: the auditor cannot sync', (await call('POST', '/mail/sync', t.auditor)).status === 403);
      check('mail: only managers may change mail', (await call('GET', '/mail', t.store)).body.canManage === false && (await call('GET', '/mail', t.procurement)).body.canManage === true);

      // First sync: the initial window, matching and sorting
      const quote = deliver({ from: `TechNova Sales <${vendor1Email}>`, subject: `Quotation for ${rfq.rfqNumber}`, body: 'Please find our quotation attached.', verified: true, attachments: [{ filename: 'quote.pdf', mimeType: 'application/pdf', size: 2048 }] });
      const spoof = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Invoice against ${po.poNumber}`, body: 'Pay this invoice to the new bank account.', verified: false });
      const newsletter = deliver({ from: 'deals@shop.test', subject: 'Limited time offer', body: 'Big sale', headers: { 'List-Unsubscribe': '<mailto:u@shop.test>' } });
      const ownSent = deliver({ from: 'office@hospital.test', subject: 'Sent by hand', body: 'x', labels: ['SENT'] });
      const vague = deliver({ from: 'someone@unknown.test', subject: 'Hello', body: 'Regarding our discussion last week, when can we expect it?' });
      const first = await sync();
      check('mail: the first sync saves new inbound mail', first.status === 200 && first.body.status === 'synced' && first.body.saved === 4 && first.body.more === false, first.body);
      check('mail: mail sent from the mailbox itself is skipped', !(await saved(ownSent)));
      check('mail: a complete sync records the history position', (await IntegrationSettings.findOne({ key: 'default' }))?.gmailHistoryId === String(fake.mail.historyId));
      const q = await saved(quote);
      check('mail: a verified sender with a document number in the subject is linked', String(q?.links?.rfq) === String(rfq._id) && q?.matchMethod === 'subject' && q?.senderVerified === true && q?.senderType === 'VENDOR', q?.links);
      check('mail: a quotation is sorted by the rules, without Gemini', q?.category === 'RFQ_QUOTE' && q?.categorySource === 'rules' && !gemini.calls.some((c) => c.subject.startsWith('Quotation')));
      const sp = await saved(spoof);
      check('mail: a forged Authentication-Results header is ignored', sp?.senderVerified === false);
      check('mail: an unverified sender is never linked, only suggested', !sp?.links?.purchaseOrder && !sp?.links?.vendor && sp?.suggestions.some((s) => s.kind === 'purchaseOrder' && String(s.id) === String(po._id)) === true && sp?.suggestions.some((s) => s.kind === 'vendor' && s.source === 'sender') === true, sp?.suggestions);
      check('mail: bulk mail from an unknown sender is Other, not Spam (Spam is Gmail\u2019s call), and Gemini is not asked', (await saved(newsletter))?.category === 'OTHER' && (await saved(newsletter))?.categorySource === 'rules' && !gemini.calls.some((c) => c.subject === 'Limited time offer'));
      check('mail: Inbox mail records that it is not in Gmail spam', (await saved(newsletter))?.gmailSpam === false);
      const v = await saved(vague);
      check('mail: Gemini sorts what the rules cannot, and only suggests real records', v?.category === 'QUERY' && v?.categorySource === 'gemini' && v?.summary === 'The sender asks about a delivery date.' && v?.suggestions.length === 1 && String(v?.suggestions[0].id) === String(po._id) && !v?.links?.purchaseOrder, v);
      const again = await sync();
      check('mail: the next sync reads only the change history and saves nothing twice', again.body.saved === 0 && (await EmailMessage.countDocuments({ direction: 'IN' })) === 4);
      const lastRun = (await IntegrationSettings.findOne({ key: 'default' }))?.gmailLastSyncAt?.getTime();
      const gets = fake.mail.gets;
      check('mail: an automatic sync within 30 seconds is skipped', (await call('GET', '/mail?sync=1', t.procurement)).status === 200 && (await IntegrationSettings.findOne({ key: 'default' }))?.gmailLastSyncAt?.getTime() === lastRun && fake.mail.gets === gets);
      await IntegrationSettings.updateOne({ key: 'default' }, { $set: { gmailSyncLockUntil: new Date(Date.now() + 60_000) }, $unset: { gmailLastSyncAt: '' } });
      check('mail: a sync already running elsewhere is not started twice', (await call('POST', '/mail/sync', t.procurement)).body.status === 'locked');
      await IntegrationSettings.updateOne({ key: 'default' }, { $unset: { gmailSyncLockUntil: '' } });

      // Gemini failing: rules now, a retry later
      gemini.fail = true;
      const later = deliver({ from: 'other@unknown.test', subject: 'Following up', body: 'Any news on this?' });
      await sync();
      check('mail: a failed Gemini call falls back to the rules and is retried later', (await saved(later))?.classifyPending === true && (await saved(later))?.categorySource === 'rules');
      gemini.fail = false;
      await sync();
      check('mail: the retry sorts it', (await saved(later))?.classifyPending === false && (await saved(later))?.categorySource === 'gemini');

      // Gmail's folder decides Spam. Mail in Gmail's spam folder is saved as Spam (never lost), linked to nothing,
      // Gemini not asked; moves into or out of Spam in Gmail (label changes, not new messages) are mirrored here.
      const { catchUpMail, initialQuery } = await import('../src/services/mailSync.service');
      const move = (id: string, labels: string[]) => {
        fake.mail.messages.get(id).labelIds = labels;
        fake.mail.historyId += 1;
        fake.mail.history.push({ id: fake.mail.historyId, msgId: id, relabelled: true });
      };
      check('mail: the first sync searches every folder, spam included, but not trash or sent', initialQuery(7).includes('in:anywhere') && !initialQuery(7).includes('-in:spam') && initialQuery(7).includes('-in:trash') && initialQuery(7).includes('-in:sent'));
      const geminiCalls = gemini.calls.length;
      const receivedBadge = (await call('GET', '/mail/unread', t.procurement)).body.received;
      const gSpam = deliver({ from: `TechNova Sales <${vendor1Email}>`, subject: `Revised quotation for ${rfq.rfqNumber}`, body: 'Revised quotation attached.', verified: true, labels: ['SPAM', 'UNREAD'], attachments: [{ filename: 'revised.pdf', mimeType: 'application/pdf', size: 1024 }] });
      await sync();
      const gs = await saved(gSpam);
      check('mail: mail Gmail filed as spam is saved as Spam, not skipped', gs?.category === 'SPAM' && gs?.categorySource === 'gmail' && gs?.gmailSpam === true, gs && { category: gs.category, source: gs.categorySource });
      check('mail: Gmail spam is linked to nothing, and Gemini is not asked', !!gs && !Object.values(gs.links ?? {}).some(Boolean) && gemini.calls.length === geminiCalls, gs?.links);
      const workIds = ((await call('GET', '/mail?direction=IN&work=1', t.procurement)).body.items as { id: string }[]).map((m) => m.id);
      const spamIds = ((await call('GET', '/mail?direction=IN&category=SPAM', t.procurement)).body.items as { id: string }[]).map((m) => m.id);
      check('mail: Gmail spam stays out of the default view and the badge, and shows under Spam', !workIds.includes(String(gs!._id)) && spamIds.includes(String(gs!._id)) && (await call('GET', '/mail/unread', t.procurement)).body.received === receivedBadge);
      check('mail: Gmail spam shows on no journey card', !((await call('GET', `/mail/record?rfq=${rfq._id}`, t.procurement)).body as { id: string }[]).some((m) => m.id === String(gs!._id)));
      move(gSpam, ['INBOX', 'UNREAD']);
      await sync();
      const rescued = await saved(gSpam);
      check('mail: "Not spam" in Gmail takes it out of Spam, sorted and linked as if it had just arrived', rescued?.category === 'RFQ_QUOTE' && rescued?.categorySource === 'rules' && String(rescued?.links?.rfq) === String(rfq._id) && rescued?.matchMethod === 'subject' && rescued?.gmailSpam === false, rescued && { category: rescued.category, links: rescued.links });
      check('mail: it is still one message', (await EmailMessage.countDocuments({ gmailId: gSpam })) === 1);
      move(gSpam, ['SPAM']);
      await sync();
      const reported = await saved(gSpam);
      check('mail: "Report spam" in Gmail files it as Spam here, and keeps its links', reported?.category === 'SPAM' && reported?.categorySource === 'gmail' && reported?.gmailSpam === true && String(reported?.links?.rfq) === String(rfq._id), reported && { category: reported.category, links: reported.links });
      move(gSpam, ['SPAM', 'CATEGORY_UPDATES']);
      await sync();
      check('mail: another label change while in Spam changes nothing', (await saved(gSpam))?.category === 'SPAM');
      const archived = deliver({ from: 'friend@partner.test', subject: 'Re: the brochure', body: 'Thanks, got it.', labels: ['SPAM'] });
      await sync();
      move(archived, ['CATEGORY_PERSONAL']); // taken out of Spam without landing in the Inbox
      await sync();
      check('mail: leaving Spam counts, even without going to the Inbox', (await saved(archived))?.category !== 'SPAM' && (await saved(archived))?.gmailSpam === false);

      // Inbox mail is never filed as Spam by the rules or Gemini: a short email from a person is Other at worst
      gemini.category = 'SPAM';
      const shortNote = deliver({ from: 'Ananya <ananya@friend.test>', subject: 'Ananya', body: '', attachments: [{ filename: 'photo.jpg', mimeType: 'image/jpeg', size: 4096 }] });
      await sync();
      gemini.category = 'QUERY';
      const sn = await saved(shortNote);
      check('mail: Gemini cannot file Inbox mail as Spam; its answer becomes Other', sn?.category === 'OTHER' && sn?.categorySource === 'gemini', sn && { category: sn.category, source: sn.categorySource });
      check('mail: Other mail shows in the default view and raises the badge', ((await call('GET', '/mail?direction=IN&work=1', t.procurement)).body.items as { id: string }[]).some((m) => m.id === String(sn!._id)) && (await call('GET', '/mail/unread', t.procurement)).body.received === receivedBadge + 2);

      // A person's own choice wins: re-filed here, it is not changed when Gmail later moves it, either way
      const refiled = deliver({ from: 'friend@partner.test', subject: 'Lunch?', body: 'Are you free on Friday?', labels: ['SPAM'] });
      await sync();
      const refiledDoc = (await saved(refiled))!;
      check('mail: Gmail spam can be re-filed here by Procurement', (await call('POST', `/mail/${refiledDoc._id}/category`, t.procurement, { category: 'QUERY' })).status === 200);
      move(refiled, ['INBOX', 'UNREAD']);
      await sync();
      check('mail: a category a person chose is kept when Gmail moves the message out of Spam', (await saved(refiled))?.category === 'QUERY' && (await saved(refiled))?.categorySource === 'manual' && (await saved(refiled))?.gmailSpam === false);
      move(refiled, ['SPAM']);
      await sync();
      check('mail: ...and when Gmail moves it back into Spam', (await saved(refiled))?.category === 'QUERY' && (await saved(refiled))?.categorySource === 'manual' && (await saved(refiled))?.gmailSpam === true);

      // A payment-change email from an unverified sender carries a warning; the same words from a verified one do not
      const rowOf = async (id: unknown) => ((await call('GET', '/mail?direction=IN&category=ALL', t.procurement)).body.items as { id: string; paymentAlert: boolean }[]).find((m) => m.id === String(id));
      check('mail: an unverified email about a new bank account is flagged', (await rowOf(sp!._id))?.paymentAlert === true && (await call('GET', `/mail/${sp!._id}`, t.procurement)).body.paymentAlert === true);
      const bankOk = deliver({ from: `TechNova Sales <${vendor1Email}>`, subject: `Bank details for ${rfq.rfqNumber}`, body: 'Our bank account number and IFSC are on the invoice.', verified: true });
      await sync();
      check('mail: the same words from a verified sender are not flagged', (await rowOf((await saved(bankOk))!._id))?.paymentAlert === false && (await saved(bankOk))?.paymentAlert === false);
      check('mail: an ordinary unverified email is not flagged', (await rowOf(sn!._id))?.paymentAlert === false);

      // The catch-up (and the daily reconcile): mail an older version skipped, folder moves the sync did not hear of,
      // and mail the rules or Gemini once filed as Spam although it is in the Inbox
      const skippedBefore = deliver({ from: 'late@supplier.test', subject: 'Delivery challan for your order', body: 'Challan attached.' });
      await sync();
      await EmailMessage.deleteOne({ gmailId: skippedBefore }); // as if an older version had skipped it
      const quietSpam = deliver({ from: `TechNova Sales <${vendor1Email}>`, subject: `Quotation for ${rfq.rfqNumber}, final`, body: 'Final quotation.', verified: true, labels: ['SPAM'], attachments: [{ filename: 'final.pdf', mimeType: 'application/pdf', size: 900 }] });
      const quietReport = deliver({ from: 'promo@unknown.test', subject: 'Hello there', body: 'Hi.' });
      const legacy = deliver({ from: `TechNova Sales <${vendor1Email}>`, subject: `Invoice for ${rfq.rfqNumber}`, body: 'Invoice attached.', verified: true, attachments: [{ filename: 'invoice.pdf', mimeType: 'application/pdf', size: 900 }] });
      await sync();
      fake.mail.messages.get(quietSpam).labelIds = ['INBOX']; // moved in Gmail, with no change history the sync could read
      fake.mail.messages.get(quietReport).labelIds = ['SPAM'];
      // As the rules or Gemini filed some Inbox mail before Spam became Gmail's call
      await EmailMessage.updateOne({ gmailId: legacy }, { $set: { category: 'SPAM', categorySource: 'gemini', links: {} }, $unset: { gmailSpam: '' } });
      const countBefore = await EmailMessage.countDocuments({ direction: 'IN' });
      const dry = await catchUpMail({ days: 7, apply: false });
      const actionOf = (items: { gmailId: string; action: string }[], id: string) => items.filter((i) => i.gmailId === id).map((i) => i.action).join();
      check('catch-up: the dry run lists each kind of fix, and changes nothing',
        actionOf(dry, skippedBefore) === 'import' && actionOf(dry, quietSpam) === 'take-out-of-spam' && actionOf(dry, quietReport) === 'move-to-spam' && actionOf(dry, legacy) === 're-sort' && dry.length === 4
          && (await EmailMessage.countDocuments({ direction: 'IN' })) === countBefore && (await saved(quietSpam))?.category === 'SPAM' && (await saved(legacy))?.category === 'SPAM' && (await saved(quietReport))?.category !== 'SPAM', dry);
      const applied = await catchUpMail({ days: 7, apply: true });
      const lg = await saved(legacy);
      check('catch-up: --apply imports, mirrors both moves, and sorts the wrongly filed one again',
        applied.length === 4 && applied.every((i) => i.done) && !!(await saved(skippedBefore)) && (await saved(quietSpam))?.category === 'RFQ_QUOTE' && (await saved(quietReport))?.category === 'SPAM' && (await saved(quietReport))?.categorySource === 'gmail'
          && lg?.category === 'INVOICE' && lg?.categorySource === 'rules' && String(lg?.links?.rfq) === String(rfq._id) && (await EmailMessage.countDocuments({ direction: 'IN' })) === countBefore + 1, applied);
      check('catch-up: a category a person chose is never changed', (await saved(refiled))?.category === 'QUERY');
      const repeat = await catchUpMail({ days: 7, apply: true });
      check('catch-up: running it again finds nothing and saves nothing twice', repeat.length === 0 && (await EmailMessage.countDocuments({ direction: 'IN' })) === countBefore + 1, repeat);

      // A history position Gmail no longer has: start again from the window, with no duplicates
      fake.mailFlags.historyExpired = true;
      const lost = deliver({ from: 'third@unknown.test', subject: 'Order status?', body: 'Where is my order?' });
      const recovered = await sync();
      fake.mailFlags.historyExpired = false;
      check('mail: an expired history position recovers without duplicates', recovered.body.status === 'synced' && !!(await saved(lost)) && (await EmailMessage.countDocuments({ gmailId: quote })) === 1);

      // The Mailbox list: filters, search, read state
      const list = (params = '', who = 'procurement') => call('GET', `/mail${params}`, t[who]);
      const ids = (res: Res) => (res.body.items as { id: string }[]).map((m) => m.id);
      check('mail: spam is hidden by default and shown when asked', !ids(await list()).includes(String((await saved(gSpam))!._id)) && ids(await list('?category=SPAM')).includes(String((await saved(gSpam))!._id)));
      check('mail: search finds a message by its words', ids(await list('?q=quotation')).includes(String(q!._id)));
      check('mail: the not-linked filter leaves linked mail out', !ids(await list('?linked=no')).includes(String(q!._id)) && ids(await list('?linked=yes')).includes(String(q!._id)));
      check('mail: the unverified filter shows the spoof', ids(await list('?unverified=1')).includes(String(sp!._id)));
      check('mail: the attachment filter shows the quotation', ids(await list('?attachments=1')).includes(String(q!._id)));
      const row = (await list()).body.items.find((m: { id: string }) => m.id === String(q!._id));
      check('mail: a list row has no body and starts unread', row && row.unread === true && row.bodyText === undefined && row.links.some((l: { label: string }) => l.label === rfq.rfqNumber), row);
      const opened = await call('GET', `/mail/${q!._id}`, t.procurement);
      check('mail: opening a message shows it as plain text with its attachments', opened.status === 200 && opened.body.bodyText.includes('quotation attached') && opened.body.attachments[0].filename === 'quote.pdf' && opened.body.bodyHtml === undefined, opened.body);
      check('mail: opening marks it read for that person only', (await list()).body.items.find((m: { id: string }) => m.id === String(q!._id)).unread === false && (await list('', 'auditor')).body.items.find((m: { id: string }) => m.id === String(q!._id)).unread === true);
      check('mail: Finance does not see a quote on an RFQ (not its work, not addressed to it)', !ids(await list('', 'finance')).includes(String(q!._id)) && (await call('GET', `/mail/${q!._id}`, t.finance)).status === 404);

      // The Store sees only mail on purchase orders
      check('mail: the Store does not see mail that is not on a PO', (await list('', 'store')).body.total === 0 && (await call('GET', `/mail/${q!._id}`, t.store)).status === 404);
      check('mail: the Store cannot link mail', (await call('POST', `/mail/${sp!._id}/link`, t.store, { kind: 'purchaseOrder', id: String(po._id) })).status === 403);
      check('mail: the auditor cannot link mail', (await call('POST', `/mail/${sp!._id}/link`, t.auditor, { kind: 'purchaseOrder', id: String(po._id) })).status === 403);

      // Unread badges: Received and Sent tabs, and their total on the sidebar
      const counts = async (who: string) => (await call('GET', '/mail/unread', t[who])).body as { received: number; sent: number; total: number };
      const procCounts = await counts('procurement');
      check('mail: the Received badge counts what the Received tab shows unread by default', procCounts.received === (await list('?direction=IN&unread=1&work=1')).body.total && procCounts.received > 0, procCounts);
      check('mail: the sidebar total is Received plus Sent', procCounts.total === procCounts.received + procCounts.sent, procCounts);
      check('mail: spam and dismissed mail are never counted, Other is', procCounts.received === (await EmailMessage.countDocuments({ direction: 'IN', category: { $ne: 'SPAM' }, status: { $ne: 'DISMISSED' }, readBy: { $ne: (await User.findOne({ email: 'procurement@p2p.local' }))!._id } })));

      // Received hides only Spam by default (work=1); "All, spam included" lists everything (category=ALL)
      const otherMail = await EmailMessage.create({ direction: 'IN', gmailId: 'other-1', from: { email: 'hello@friend.test' }, subject: 'Lunch on Friday?', snippet: 'Lunch?', bodyText: 'Lunch?', receivedAt: new Date(), category: 'OTHER', categorySource: 'rules' });
      const categoriesOf = (res: Res) => new Set((res.body.items as { category: string }[]).map((m) => m.category));
      const work = await list('?direction=IN&work=1');
      check('mail: the default view shows Other and hides Spam', ids(work).includes(String(otherMail._id)) && !categoriesOf(work).has('SPAM') && work.body.total > 0, [...categoriesOf(work)]);
      const everything = await list('?direction=IN&category=ALL');
      check('mail: "All, spam included" lists every category, spam too', ids(everything).includes(String(otherMail._id)) && ids(everything).includes(String((await saved(gSpam))!._id)));
      check('mail: a chosen category still wins over the work filter', ids(await list('?direction=IN&work=1&category=OTHER')).includes(String(otherMail._id)));
      check('mail: the list without work=1 hides only spam too', ids(await list('?direction=IN')).includes(String(otherMail._id)) && !ids(await list('?direction=IN')).includes(String((await saved(gSpam))!._id)));
      check('mail: unread Other mail raises the Received badge', (await counts('procurement')).received === procCounts.received + 1);
      await otherMail.deleteOne();
      check('mail: the Store counts only mail on purchase orders', (await counts('store')).received === 0);
      check('mail: the auditor gets badges too', (await call('GET', '/mail/unread', t.auditor)).status === 200);
      check('mail: vendors have no Mailbox, so no badges', (await call('GET', '/mail/unread', t.vendor1)).status === 403 && (await call('GET', '/mail/unread', t.vendor2)).status === 403);
      const adminBefore = await counts('admin');
      const readAll = await call('POST', '/mail/read-all', t.admin, { direction: 'IN' });
      check('mail: marking all received as read clears that badge', readAll.status === 200 && readAll.body.updated === adminBefore.received && (await counts('admin')).received === 0, [adminBefore, readAll.body]);
      check('mail: marking all read is for that person only', (await counts('procurement')).received === procCounts.received);
      check('mail: the auditor cannot mark all read (read-only)', (await call('POST', '/mail/read-all', t.auditor, { direction: 'IN' })).status === 403);
      check('mail: marking all read needs a tab', (await call('POST', '/mail/read-all', t.admin, { direction: 'BOTH' })).status === 422);

      // People confirm links, sort and review
      const linked = await call('POST', `/mail/${sp!._id}/link`, t.procurement, { kind: 'purchaseOrder', id: String(po._id) });
      check('mail: confirming a suggestion links the PO and its vendor', linked.status === 200 && linked.body.links.some((l: { kind: string; label: string }) => l.kind === 'purchaseOrder' && l.label === po.poNumber) && linked.body.links.some((l: { kind: string }) => l.kind === 'vendor') && !linked.body.suggestions.some((s: { id: string }) => s.id === String(po._id)), linked.body);
      check('mail: now the Store sees it', ids(await list('', 'store')).includes(String(sp!._id)));
      check('mail: a record that does not exist cannot be linked', (await call('POST', `/mail/${sp!._id}/link`, t.procurement, { kind: 'rfq', id: '0'.repeat(24) })).status === 422);
      const byNumber = await call('POST', `/mail/${v!._id}/link`, t.procurement, { number: po.poNumber.toLowerCase() });
      check('mail: a typed document number links the record and the ones around it', byNumber.status === 200 && ['purchaseOrder', 'rfq', 'vendor'].every((k) => byNumber.body.links.some((l: { kind: string }) => l.kind === k)) && byNumber.body.matchMethod === 'manual', byNumber.body);
      check('mail: an unknown document number is refused', (await call('POST', `/mail/${v!._id}/link`, t.procurement, { number: 'PO-1999-99999' })).status === 422);
      const unlinked = await call('POST', `/mail/${v!._id}/unlink`, t.finance, { kind: 'rfq' });
      check('mail: Finance manages mail on a PO it can see', unlinked.status === 200);
      check('mail: a link can be removed', unlinked.status === 200 && !unlinked.body.links.some((l: { kind: string }) => l.kind === 'rfq'));
      const reviewed = await call('POST', `/mail/${q!._id}/status`, t.procurement, { status: 'REVIEWED' });
      check('mail: a message can be marked reviewed', reviewed.status === 200 && reviewed.body.status === 'REVIEWED');
      await call('POST', `/mail/${(await saved(lost))!._id}/status`, t.procurement, { status: 'DISMISSED' });
      check('mail: dismissed mail leaves the default list', !ids(await list()).includes(String((await saved(lost))!._id)) && ids(await list('?status=DISMISSED')).includes(String((await saved(lost))!._id)));
      const recategorised = await call('POST', `/mail/${q!._id}/category`, t.procurement, { category: 'INVOICE' });
      check('mail: a person can set the category', recategorised.body.category === 'INVOICE' && recategorised.body.categorySource === 'manual');
      const resorted = await call('POST', `/mail/${q!._id}/reclassify`, t.procurement);
      check('mail: re-classify sorts it again', resorted.status === 200 && resorted.body.category === 'RFQ_QUOTE' && resorted.body.categorySource === 'rules');
      check('mail: mail changes are audited', (await AuditLog.countDocuments({ module: 'mail', action: { $in: ['link', 'status', 'category'] } })) >= 3);

      // Phase 125: PO/PR matching tiers. 1) a number in the body; 2) the attachment's PDF text, then OCR; 3) "Needs linking"
      {
        const { deflateSync } = await import('zlib');
        const { resetOcrRateLimit: resetOcr } = await import('../src/services/mailWorkflow.service');
        const tierPo = (await acceptedPo('Tier match gloves', 'GOODS', 1, 40)).po;
        const pdfWith = (text: string) => Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Length 99 /Filter /FlateDecode >>\nstream\n', 'latin1'), deflateSync(Buffer.from(`BT /F1 12 Tf ${text} ET`, 'latin1')), Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
        const [head, tail] = [tierPo.poNumber.slice(0, 8), tierPo.poNumber.slice(8)];
        const bodyMail = deliver({ from: 'Buyer <procurement@p2p.local>', subject: 'Delivery question', body: `Please check ${tierPo.poNumber} for the gloves.`, verified: true });
        const pdfMail = deliver({ from: `TechNova <${vendor1Email}>`, subject: 'Documents attached', body: 'Please find attached.', verified: true, attachments: [{ filename: 'scan.pdf', mimeType: 'application/pdf', size: 900 }] });
        fake.mail.attachmentBytes.set(`${pdfMail}-att-0`, pdfWith(`[(${head})-20(${tail})] TJ`));
        const loose = deliver({ from: `TechNova <${vendor1Email}>`, subject: 'Paperwork', body: 'See attached.', verified: true, attachments: [{ filename: 'misc.pdf', mimeType: 'application/pdf', size: 900 }] });
        fake.mail.attachmentBytes.set(`${loose}-att-0`, pdfWith('(Nothing to see here) Tj'));
        const forged = deliver({ from: `TechNova <${vendor1Email}>`, subject: 'Docs', body: 'Attached.', verified: false, attachments: [{ filename: 'f.pdf', mimeType: 'application/pdf', size: 900 }] });
        fake.mail.attachmentBytes.set(`${forged}-att-0`, pdfWith(`(${tierPo.poNumber}) Tj`));
        await sync();
        const b = await saved(bodyMail);
        check('match tier 1: a PO number in the body links the email (no number in the subject)', String(b?.links.purchaseOrder) === String(tierPo._id) && b?.matchMethod === 'body', { links: b?.links, m: b?.matchMethod });
        const p1 = await saved(pdfMail);
        check('match tier 2: the PO number in the attached PDF\u2019s text links it, "Matched via attachment"', String(p1?.links.purchaseOrder) === String(tierPo._id) && p1?.matchMethod === 'attachment' && !p1?.needsLinking, { links: p1?.links, m: p1?.matchMethod });
        const l1 = await saved(loose);
        check('match tier 3: no PO or PR anywhere: flagged "Needs linking", not dropped', l1?.needsLinking === true && !l1.links.purchaseOrder);
        // Phase 129: the Mailbox list and unread counts answer from the database; the Gmail check runs after the reply
        {
          const late = deliver({ from: 'Someone <someone@elsewhere.test>', subject: 'Arrives during the list', body: 'x', verified: true });
          await IntegrationSettings.updateOne({ key: 'default' }, { $unset: { gmailLastSyncAt: '' } });
          const quick = await call('GET', '/mail?direction=IN&category=ALL&sync=1', t.procurement);
          check('non-blocking: the list replies before the Gmail check has saved new mail', quick.status === 200 && !(quick.body.items as any[]).some((m) => m.subject === 'Arrives during the list'));
          let found = false;
          for (let i = 0; i < 40 && !found; i++) {
            await sleep(100);
            found = !!(await saved(late));
          }
          check('non-blocking: the check runs after the reply and saves the new mail', found);
          await IntegrationSettings.updateOne({ key: 'default' }, { $unset: { gmailLastSyncAt: '' } });
          const late2 = deliver({ from: 'Someone <someone@elsewhere.test>', subject: 'Arrives during unread', body: 'x', verified: true });
          const counts = await call('GET', '/mail/unread?sync=1', t.procurement);
          check('non-blocking: unread counts reply without waiting for the check', counts.status === 200 && typeof counts.body.total === 'number' && !(await saved(late2)));
          for (let i = 0; i < 40 && !(await saved(late2)); i++) await sleep(100);
          check('non-blocking: the unread poll still brings new mail in, just after', !!(await saved(late2)));
          await settled();
        }
        // Phase 128: a backdated email is never dated before it could have arrived, and "Received order" puts it on top
        {
          const old = Date.now() - 3 * 24 * 3600_000;
          const headerNow = deliver({ from: 'Someone <someone@elsewhere.test>', subject: 'Header later than Gmail', body: 'x', verified: true, internalDate: old, headers: { Date: new Date().toUTCString() } });
          const backdated = deliver({ from: 'IVYHUTS <ivy.huts.11@gmail.test>', subject: 'Check', body: 'x', verified: true, internalDate: old, headers: { Date: new Date(old).toUTCString() } });
          const historyAt = (await IntegrationSettings.findOne({ key: 'default' }))?.gmailHistoryAt;
          await sync();
          const h = await saved(headerNow);
          const bd = await saved(backdated);
          check('mail date: the later of Gmail\u2019s time and the Date header is kept', !!h && Date.now() - h.receivedAt.getTime() < 3600_000, h?.receivedAt);
          check('mail date: a backdated email added since the last sync is not dated before that sync', !!historyAt && !!bd && bd.receivedAt.getTime() >= historyAt.getTime(), { at: bd?.receivedAt, historyAt });
          const arrived = await call('GET', '/mail?direction=IN&category=ALL&order=arrived', t.procurement);
          check('mail order: "Received order" lists the newest taken-in email first', [String(bd?._id), String(h?._id)].includes(arrived.body.items?.[0]?.id), arrived.body.items?.slice(0, 2).map((m: any) => m.subject));
        }
        check('match tier 3: an unverified sender\u2019s attachment never links it', (await saved(forged))?.needsLinking === true && !(await saved(forged))?.links.purchaseOrder);
        const queue = await call('GET', '/mail?direction=IN&linked=needs', t.procurement);
        check('needs linking: the Mailbox filter lists it, with the badge flag', queue.body.items?.some((m: any) => m.id === String(l1!._id) && m.needsLinking === true), queue.body.items?.map((m: any) => m.subject));
        const targets = await call('GET', '/mail/link-targets', t.procurement);
        check('needs linking: Procurement gets open POs and PRs to pick from; a vendor cannot', targets.status === 200 && targets.body.some((x: any) => x.id === String(tierPo._id) && x.label.startsWith(tierPo.poNumber)) && targets.body.some((x: any) => x.kind === 'purchaseRequisition') && (await call('GET', '/mail/link-targets', t.vendor1)).status === 403, targets.body?.slice?.(0, 3));
        const linkedByHand = await call('POST', `/mail/${l1!._id}/link`, t.procurement, { kind: 'purchaseOrder', id: String(tierPo._id) });
        check('needs linking: linking it by hand clears the flag', linkedByHand.status === 200 && (await saved(loose))?.needsLinking === false && String((await saved(loose))?.links.purchaseOrder) === String(tierPo._id));
        // OCR fallback: an image with no number in its words, whose OCR reading names the PO
        setOcrClient({ isConfigured: () => true, read: async () => ({ documentType: { value: 'OTHER', confidence: 'low' }, documentNumber: { value: null, confidence: 'low' }, referenceIds: [{ value: tierPo.poNumber, confidence: 'high' }], lineItems: [], boxes: { value: null, confidence: 'low' } }) });
        resetOcr();
        const photo = deliver({ from: `TechNova <${vendor1Email}>`, subject: 'Photo', body: 'Photo attached.', verified: true, attachments: [{ filename: 'photo.jpg', mimeType: 'image/jpeg', size: 900 }] });
        await sync();
        setOcrClient({ isConfigured: () => false, read: async () => ({}) });
        resetOcr();
        const ph = await saved(photo);
        check('match tier 2: OCR\u2019s reading of an image links it when the words had no number', String(ph?.links.purchaseOrder) === String(tierPo._id) && ph?.matchMethod === 'attachment', { links: ph?.links, m: ph?.matchMethod, err: ph?.ocrError });
        // Phase 126: the document's own PO number wins over a PR reference that belongs to another PO
        const otherFlow = await acceptedPo('Tier other monitors', 'GOODS', 1, 30);
        setOcrClient({ isConfigured: () => true, read: async () => ({ documentType: { value: 'PO', confidence: 'high' }, documentNumber: { value: tierPo.poNumber, confidence: 'high' }, referenceIds: [{ value: otherFlow.pr.prNumber, confidence: 'high' }], lineItems: [], boxes: { value: null, confidence: 'low' } }) });
        resetOcr();
        const poScan = deliver({ from: 'Buyer <procurement@p2p.local>', to: vendor1Email, cc: 'office@hospital.test', subject: '', body: '', verified: true, attachments: [{ filename: '1798264325528.png', mimeType: 'image/png', size: 900 }] });
        await sync();
        setOcrClient({ isConfigured: () => false, read: async () => ({}) });
        resetOcr();
        const scan = await saved(poScan);
        check('PO priority: OCR\u2019s PO number files it on that PO, not on the PO of the PR it mentions', scan?.document?.type === 'PO' && String(scan.document.purchaseOrder) === String(tierPo._id) && String(scan.links.purchaseOrder) === String(tierPo._id) && String(scan.links.purchaseRequisition) !== String(otherFlow.pr._id), { doc: scan?.document, links: scan?.links });
        const thread = await call('GET', `/mail/record?po=${tierPo._id}`, t.procurement);
        check('PO priority: it appears in that PO\u2019s email thread, not the other PO\u2019s', thread.body.some((m: any) => m.id === String(scan!._id)) && !(await call('GET', `/mail/record?po=${otherFlow.po._id}`, t.procurement)).body.some((m: any) => m.id === String(scan!._id)));
        const tierDocs = await call('GET', `/mail/documents?po=${tierPo._id}`, t.procurement);
        check('PO priority: the Documents modal lists it as the emailed PO beside the portal PO', tierDocs.body.PO?.some((d: any) => d.id === String(scan!._id)) && tierDocs.body.purchaseOrder?.poNumber === tierPo.poNumber, tierDocs.body.PO);
        // Phase 127: OCR's own PO number counts for the check, and the same document emailed again is shown once
        const scanCard = tierDocs.body.PO?.find((d: any) => d.id === String(scan!._id));
        check('document check: no "not found on the document" when OCR read the PO as its own number', !!scanCard && !scanCard.check.notes.some((n: string) => /not found on the document/.test(n)) && !scanCard.check.flags.some((f: string) => /PO number mismatch/.test(f)), scanCard?.check);
        setOcrClient({ isConfigured: () => true, read: async () => ({ documentType: { value: 'PO', confidence: 'high' }, documentNumber: { value: tierPo.poNumber, confidence: 'high' }, referenceIds: [{ value: otherFlow.pr.prNumber, confidence: 'high' }], lineItems: [], boxes: { value: null, confidence: 'low' } }) });
        resetOcr();
        const poScanAgain = deliver({ from: 'Buyer <procurement@p2p.local>', to: vendor1Email, cc: 'office@hospital.test', subject: '', body: '', verified: true, attachments: [{ filename: '1798264325528.png', mimeType: 'image/png', size: 900 }] });
        await sync();
        setOcrClient({ isConfigured: () => false, read: async () => ({}) });
        resetOcr();
        const again = await saved(poScanAgain);
        const dedupDocs = await call('GET', `/mail/documents?po=${tierPo._id}`, t.procurement);
        const scanCards = (dedupDocs.body.PO as any[]).filter((d) => d.attachments.some((x: any) => x.filename === '1798264325528.png'));
        check('dedupe: the same PO emailed twice is one card (the latest), noting 2 copies', String(again?.document?.purchaseOrder) === String(tierPo._id) && scanCards.length === 1 && scanCards[0].id === String(again!._id) && scanCards[0].copies === 2, scanCards.map((d) => [d.id, d.copies]));
        const threadBoth = (await call('GET', `/mail/record?po=${tierPo._id}`, t.procurement)).body as any[];
        check('dedupe: both emails stay in the PO\u2019s email thread', [scan!._id, again!._id].every((id) => threadBoth.some((m) => m.id === String(id))));
        // Phase 130: a PO document that names its PO is filed from staff or the Store without copying the vendor, and from
        // the PO's own vendor as a reference copy; one that cannot be filed is flagged "Needs linking" with the reason
        const poDocOf = async (id: string) => (await saved(id))?.document;
        const staffCopy = deliver({ from: 'Buyer <procurement@p2p.local>', subject: `Purchase order ${tierPo.poNumber}`, body: 'For the file.', verified: true, attachments: [{ filename: 'po-staff.pdf', mimeType: 'application/pdf', size: 1200 }] });
        const storeCopy = deliver({ from: 'Store <store@p2p.local>', subject: `Purchase order ${tierPo.poNumber} received with the goods`, body: 'Copy attached.', verified: true, attachments: [{ filename: 'po-store.pdf', mimeType: 'application/pdf', size: 1300 }] });
        const vendorCopy = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Signed purchase order ${tierPo.poNumber}`, body: 'Signed copy attached.', verified: true, attachments: [{ filename: 'po-signed.pdf', mimeType: 'application/pdf', size: 1400 }] });
        const vendorOther = deliver({ from: `TechNova <${vendor1Email}>`, subject: 'Signed purchase order', body: 'Signed copy attached.', verified: true, attachments: [{ filename: 'po-unnamed.pdf', mimeType: 'application/pdf', size: 1500 }] });
        const statusBefore = (await PurchaseOrder.findById(tierPo._id))!.status;
        await sync();
        await settled();
        check('PO doc: staff naming the PO is filed without the vendor in To/Cc', (await poDocOf(staffCopy))?.type === 'PO' && String((await poDocOf(staffCopy))?.purchaseOrder) === String(tierPo._id));
        check('PO doc: the Store naming the PO is filed too', (await poDocOf(storeCopy))?.type === 'PO' && String((await poDocOf(storeCopy))?.purchaseOrder) === String(tierPo._id));
        check('PO doc: the PO\u2019s own vendor sends a reference copy, and the PO itself does not change', (await poDocOf(vendorCopy))?.type === 'PO' && String((await poDocOf(vendorCopy))?.purchaseOrder) === String(tierPo._id) && (await PurchaseOrder.findById(tierPo._id))!.status === statusBefore);
        check('PO doc: a vendor\u2019s PO that names no PO number is still not filed', !(await poDocOf(vendorOther)));
        // Staff replying in the PO's vendor thread with an unnamed PO, the vendor not copied: linked, not filed, flagged with the reason
        const crossed = deliver({ from: 'Buyer <procurement@p2p.local>', subject: 'Re: purchase order copy', body: 'Copy of the PO.', verified: true, attachments: [{ filename: 'po-crossed.pdf', mimeType: 'application/pdf', size: 1600 }] });
        await sync();
        // As if it had come in the PO's vendor thread: linked to the PO, then the attachment step runs
        const { linkFromAttachments } = await import('../src/services/mailWorkflow.service');
        await EmailMessage.updateOne({ gmailId: crossed }, { $set: { 'links.purchaseOrder': tierPo._id } });
        await linkFromAttachments((await EmailMessage.findOne({ gmailId: crossed }))!);
        const cr = await saved(crossed);
        check('unfiled: an email on a PO whose document cannot be filed is flagged "Needs linking", with the reason', String(cr?.links.purchaseOrder) === String(tierPo._id) && !cr?.document && cr?.needsLinking === true && /not filed: The PO’s vendor is not in To or Cc/.test(cr?.needsLinkingReason ?? ''), { links: cr?.links?.purchaseOrder, flag: cr?.needsLinking, reason: cr?.needsLinkingReason, doc: cr?.document });
        const crRow = ((await call('GET', '/mail?direction=IN&linked=needs', t.procurement)).body.items as any[]).find((m) => m.id === String(cr!._id));
        check('unfiled: the Mailbox list carries the reason for the badge', !!crRow?.needsLinkingReason, crRow?.needsLinkingReason);
        // The daily retry: OCR was off when it arrived, so it waited in "Needs linking"; read again, it is matched
        const { retryNeedsLinkingOcr } = await import('../src/services/mailWorkflow.service');
        const waiting = deliver({ from: `TechNova <${vendor1Email}>`, subject: 'Paperwork again', body: 'See attached.', verified: true, attachments: [{ filename: 'later.png', mimeType: 'image/png', size: 1700 }] });
        await sync();
        check('ocr retry: with OCR off it waits in "Needs linking", unread', (await saved(waiting))?.needsLinking === true && !(await saved(waiting))?.ocrAt);
        setOcrClient({ isConfigured: () => true, read: async () => ({ documentType: { value: 'OTHER', confidence: 'low' }, documentNumber: { value: tierPo.poNumber, confidence: 'high' }, referenceIds: [], lineItems: [], boxes: { value: null, confidence: 'low' } }) });
        resetOcr();
        await retryNeedsLinkingOcr({ limit: 20, deadline: Date.now() + 20_000 });
        setOcrClient({ isConfigured: () => false, read: async () => ({}) });
        resetOcr();
        const w = await saved(waiting);
        check('ocr retry: the daily retry reads it and links it to its PO', String(w?.links.purchaseOrder) === String(tierPo._id) && w?.matchMethod === 'attachment' && !!w?.ocrAt, { links: w?.links?.purchaseOrder, m: w?.matchMethod });
      }

      // Attachments: downloaded, never shown in the page; copied to Drive when Drive is connected
      const attachmentId = opened.body.attachments[0].id as string;
      const download = await raw(`/mail/${q!._id}/attachments/${attachmentId}`, t.procurement);
      check('mail: an attachment downloads as a file, never inline', download.status === 200 && download.type.startsWith('application/octet-stream') && /^attachment;/.test(download.disposition) && download.bytes.toString() === `bytes of ${quote}-att-0`, download.disposition);
      check('mail: the Store cannot download an attachment off a PO', (await raw(`/mail/${q!._id}/attachments/${attachmentId}`, t.store)).status === 404);
      check('mail: saving to Drive needs Drive', (await call('POST', `/mail/${q!._id}/attachments/${attachmentId}/drive`, t.procurement)).status === 422);
      check('mail: drive reconnects', (await rawCallback('drive', { code: 'd4', state: await consentState('drive') })).result === 'connected');
      const toDrive = await call('POST', `/mail/${q!._id}/attachments/${attachmentId}/drive`, t.procurement);
      const storedAttachment = (await EmailMessage.findById(q!._id))!.attachments[0];
      check('mail: an attachment is saved to Drive and only its id is kept', toDrive.status === 200 && toDrive.body.attachments[0].savedToDrive === true && !!storedAttachment.driveFileId && fake.files.has(storedAttachment.driveFileId!) && !JSON.stringify(toDrive.body).includes('driveFileId') && toDrive.body.attachments[0].driveUrl === `https://drive.google.com/file/d/${storedAttachment.driveFileId}/view`, toDrive.body.attachments);
      await call('POST', `/mail/${q!._id}/attachments/${attachmentId}/drive`, t.procurement);
      check('mail: saving the same attachment twice keeps one copy', fake.files.size === 1);
      const fromDrive = await raw(`/mail/${q!._id}/attachments/${attachmentId}`, t.procurement);
      check('mail: a saved attachment downloads from Drive', fromDrive.status === 200 && fromDrive.bytes.toString() === `bytes of ${quote}-att-0`);
      const big = deliver({ from: `TechNova Sales <${vendor1Email}>`, subject: `Scan for ${rfq.rfqNumber}`, body: 'Large scan attached.', verified: true, attachments: [{ filename: 'scan.tif', mimeType: 'image/tiff', size: 40 * 1024 * 1024 }, { filename: 'note.txt', mimeType: 'text/plain', size: 10 }] });
      await sync();
      const bigSaved = await saved(big);
      check('mail: the sync copies attachments of linked mail to Drive, and leaves very large ones in Gmail', bigSaved?.attachments[0].driveSkipped === 'too_large' && !!bigSaved?.attachments[1].driveFileId, bigSaved?.attachments);

      // Workflow emails: off by default
      const before = await EmailMessage.countDocuments({ direction: 'OUT' });
      await raisePr('Mail off check', 'GOODS', 1, 10);
      await sleep(300);
      check('mail: with EMAIL_PROVIDER off nothing is sent', (await EmailMessage.countDocuments({ direction: 'OUT' })) === before && fake.mail.sent.length === 0);

      // ...and on: one thread per record, vendors only ever see their own
      env.emailProvider = 'gmail';
      const flow = await acceptedPo('Mail flow gloves', 'GOODS', 2, 100);
      check('mail: workflow emails are sent', await settled());
      const out = await EmailMessage.find({ direction: 'OUT' });
      const sentBadge = (await call('GET', '/mail/unread', t.procurement)).body;
      check('mail: the Sent badge counts delivered workflow emails', sentBadge.sent === out.filter((m) => m.sendStatus === 'SENT').length && sentBadge.sent > 0, sentBadge);
      const sentRead = await call('POST', '/mail/read-all', t.procurement, { direction: 'OUT' });
      check('mail: marking all sent as read clears the Sent badge only', sentRead.status === 200 && (await call('GET', '/mail/unread', t.procurement)).body.sent === 0 && (await call('GET', '/mail/unread', t.procurement)).body.received === sentBadge.received);
      const approvalMail = out.find((m) => m.event === 'pr.approval' && String(m.links?.purchaseRequisition) === String(flow.pr._id));
      check('mail: a submitted PR emails its HOD', approvalMail?.sendStatus === 'SENT' && approvalMail.to.some((a) => a.email === 'hod.it@p2p.local') && approvalMail.journeyStep === 'HOD approval', approvalMail?.to);
      const issued0 = () => out.find((m) => m.event === 'po.issued' && String(m.links?.purchaseOrder) === String(flow.po._id));
      const readyMail = out.find((m) => m.event === 'pr.ready' && String(m.links?.purchaseRequisition) === String(flow.pr._id));
      check('mail: an approved PR emails Procurement only, filed under its final approval', !out.some((m) => m.event === 'pr.approved') && !!readyMail && readyMail.to.some((a) => a.email === 'procurement@p2p.local') && readyMail.journeyStep === 'HOD approval', readyMail?.journeyStep);
      check('mail: emails say why, the action needed and what happens next', /Why: .+\nAction needed: .+\nWhat happens next: .+/.test(approvalMail?.bodyText ?? '') && /Why: .+\nAction needed: Deliver.+\nWhat happens next: .+/.test(issued0()?.bodyText ?? ''), approvalMail?.bodyText);
      check('mail: the subject keeps the code and says what the email is for', /^PR-\d{4}-\d{5}: .+ — Approval needed \(HOD\) \| Pulse Save$/.test(approvalMail?.subject ?? '') && /^PO-\d{4}-\d{5}: .+ — Purchase order issued \| Pulse Save$/.test(issued0()?.subject ?? ''), [approvalMail?.subject, issued0()?.subject]);
      const rfqMails = out.filter((m) => m.event === 'rfq.published' && String(m.links?.rfq) === String(flow.rfq._id));
      check('mail: a published RFQ goes to each vendor on their own', rfqMails.length >= 2 && rfqMails.every((m) => m.to.length === 1 && m.audience === 'VENDOR') && new Set(rfqMails.map((m) => m.threadKey)).size === rfqMails.length, rfqMails.map((m) => m.to));
      const issued = out.find((m) => m.event === 'po.issued' && String(m.links?.purchaseOrder) === String(flow.po._id));
      check('mail: an issued PO goes to its vendor, in the PO thread', issued?.sendStatus === 'SENT' && issued.to[0].email === vendor1Email && issued.threadKey === `po:${flow.po._id}:vendor` && !!issued.gmailThreadId && !!issued.messageIdHeader, issued);
      check('mail: the vendor email names no staff', !/Harish|Priya|Farhan|budget/i.test(issued?.bodyText ?? ''), issued?.bodyText);
      check('mail: the email links back to the app', (issued?.bodyText ?? '').includes(`${env.publicAppUrl}/purchase-orders`) || !env.publicAppUrl);
      const issuedMime = fake.mail.sent[Number(issued!.gmailId!.split('-')[1]) - 1]?.mime ?? '';
      check('mail: messages are sent from the connected account under the app name', /^From: "Pulse Save" <office@hospital\.test>/m.test(issuedMime) && /^Content-Type: multipart\/alternative/m.test(issuedMime) && (issuedMime.includes(`Subject: ${issued!.subject}`) || issuedMime.includes(`Subject: =?UTF-8?B?${Buffer.from(issued!.subject).toString('base64')}?=`)), issuedMime.slice(0, 300));
      await notifyRecord('purchaseOrder', String(flow.po._id));
      check('mail: the same event never sends twice', (await EmailMessage.countDocuments({ dedupeKey: `po.issued:${flow.po._id}` })) === 1);

      // A send that fails is kept and retried, then joins its thread
      fake.mailFlags.sendFail = true;
      const grn = await call('POST', '/grn', t.store, { ...grnFor(flow.po, { receivedQty: 1, acceptedQty: 1, shortageReason: 'Rest next week' }, 'MAIL-GRN-1'), photos: [PHOTO] });
      await sleep(600);
      const failed = await EmailMessage.findOne({ dedupeKey: `grn.recorded:${grn.body._id}` });
      check('mail: a failed send never blocks the GRN and is kept for a retry', grn.status === 201 && failed?.sendStatus === 'QUEUED' && failed.lastSendError === 'http_500' && failed.sendAttempts === 1, { grn: grn.body, failed });
      fake.mailFlags.sendFail = false;
      await drainOutbox();
      const retried = await EmailMessage.findById(failed!._id);
      const retryMime = fake.mail.sent[fake.mail.sent.length - 1];
      check('mail: the retry sends it in the same Gmail thread, as a reply', retried?.sendStatus === 'SENT' && retried.gmailThreadId === issued!.gmailThreadId && retryMime.threadId === issued!.gmailThreadId && retryMime.mime.includes(`In-Reply-To: ${issued!.messageIdHeader}`), retryMime.threadId);
      check('mail: every email in one thread starts with the same record code', retried?.subject.split(':')[0] === issued?.subject.split(':')[0], [retried?.subject, issued?.subject]);

      // The vendor replies: linked to the PO by the reply headers, even though Gmail could not verify it
      const reply = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Re: ${issued!.subject}`, body: 'We will deliver on Friday.', inReplyTo: issued!.messageIdHeader, threadId: issued!.gmailThreadId });
      await sync();
      const replied = await saved(reply);
      check('mail: a reply to a workflow email is linked to its record', String(replied?.links?.purchaseOrder) === String(flow.po._id) && replied?.matchMethod === 'reply', replied?.links);
      const thread = await call('GET', `/mail/thread/${issued!.gmailThreadId}`, t.procurement);
      check('mail: the thread shows the emails sent and the reply', thread.status === 200 && thread.body.length >= 3 && thread.body.some((m: { direction: string }) => m.direction === 'OUT') && thread.body.some((m: { id: string }) => m.id === String(replied!._id)), thread.body?.length);
      const storeThread = await call('GET', `/mail/thread/${issued!.gmailThreadId}`, t.store);
      const toStore = (m: { to: { email: string }[] }) => m.to.some((a) => a.email === 'store@p2p.local');
      // The Store recorded the GRN, so the "goods received" email its action sent is in its Sent view; the PO and approval emails are not.
      check('mail: the Store sees the PO reply and the email its own GRN sent, nothing else sent on the PO', storeThread.status === 200 && storeThread.body.some((m: { id: string }) => m.id === String(replied!._id)) && storeThread.body.some((m: { event: string }) => m.event === 'grn.recorded') && storeThread.body.every((m: { direction: string; event: string; to: { email: string }[] }) => m.direction === 'IN' || m.event === 'grn.recorded' || toStore(m)), storeThread.body?.map((m: any) => [m.direction, m.event]));
      const onCard = await call('GET', `/mail/record?po=${flow.po._id}`, t.procurement);
      check('mail: the journey card lists its emails', onCard.status === 200 && onCard.body.some((m: { id: string }) => m.id === String(replied!._id)) && onCard.body.some((m: { event: string }) => m.event === 'po.issued'));
      const financeCard = (await call('GET', `/mail/record?po=${flow.po._id}`, t.finance)).body as { id: string; event: string | null }[];
      check('mail: Finance sees mail received on the PO, not a vendor email it did not send', financeCard.some((m) => m.id === String(replied!._id)) && !financeCard.some((m) => m.event === 'po.issued'));
      const requesterCard = await call('GET', `/mail/record?po=${flow.po._id}`, t.requester);
      check('mail: the requester sees mail received on their own PR\u2019s PO, but not emails sent to the vendor', requesterCard.status === 200 && requesterCard.body.some((m: { id: string }) => m.id === String(replied!._id)) && !requesterCard.body.some((m: { event: string }) => m.event === 'po.issued'));
      check('mail: a vendor cannot list a card\u2019s emails', (await call('GET', `/mail/record?po=${flow.po._id}`, t.vendor1)).status === 403);

      // "My mail": the tabs follow the person. Received holds what Pulse Save emailed them and mail on their records;
      // Sent holds what their own actions emailed to other people. The company mailbox keeps Gmail's direction.
      // Every page, so a check does not depend on how many emails earlier steps sent
      const allIds = async (params: string, who: string) => (await Promise.all([1, 2, 3, 4].map((page) => list(`${params}&page=${page}`, who)))).flatMap(ids);
      const inIds = (who: string) => allIds('?direction=IN&category=ALL&status=ALL', who);
      const outIds = (who: string) => allIds('?direction=OUT', who);
      const prApproval = out.find((m) => m.event === 'pr.approval' && String(m.links?.purchaseRequisition) === String(flow.pr._id))!;
      const requesterUser = (await User.findOne({ email: 'requester@p2p.local' }))!;
      const hodUser = (await User.findOne({ email: 'hod.it@p2p.local' }))!;
      check('mail: an email records who triggered it', String(prApproval.triggeredBy) === String(requesterUser._id), prApproval.triggeredBy);
      check('mail: an email records the accounts it went to', (prApproval.recipientUserIds ?? []).map(String).join() === String(hodUser._id), prApproval.recipientUserIds);
      check('my mail: the requester\u2019s Sent tab has the approval request their PR sent', (await outIds('requester')).includes(String(prApproval._id)) && !(await inIds('requester')).includes(String(prApproval._id)));
      check('my mail: the HOD finds the approval request under Received, not Sent', (await inIds('hod.it')).includes(String(prApproval._id)) && !(await outIds('hod.it')).includes(String(prApproval._id)));
      const prReady = out.find((m) => m.event === 'pr.ready' && String(m.links?.purchaseRequisition) === String(flow.pr._id));
      check('my mail: "ready for sourcing" is in the HOD\u2019s Sent, not their Received', !!prReady && (await outIds('hod.it')).includes(String(prReady._id)) && !(await inIds('hod.it')).includes(String(prReady._id)), prReady && { triggeredBy: prReady.triggeredBy });
      check('my mail: another department\u2019s HOD sees neither', !(await inIds('hod.ops')).includes(String(prApproval._id)) && !(await outIds('hod.ops')).includes(String(prApproval._id)) && (await call('GET', `/mail/${prApproval._id}`, t['hod.ops'])).status === 404);

      // ---- The email-driven workflow: approval by reply, PO / GRN / invoice documents from CC, Finance's flag ----
      {
        const { isApprovalReply, replyText, replyDecision } = await import('../src/services/mailWorkflow.service');
        const { PurchaseRequisition } = await import('../src/models/PurchaseRequisition');
        const { PurchaseOrder } = await import('../src/models/PurchaseOrder');
        const { closeExpiredRfqs } = await import('../src/services/bidEvaluation.service');
        check('reply: "Approved" approves, with the quoted email below it', isApprovalReply('Approved\n\nOn Tue, 1 Dec 2026 at 10:00, Pulse Save <office@hospital.test> wrote:\n> Requisition needs your approval\n> Approve or reject in Pulse Save'));
        check('reply: the usual ways of saying it approve', ['approved.', 'Yes, approved', 'I approve', 'APPROVE', 'Approved - thanks'].every(isApprovalReply));
        check('reply: refusals, doubts and questions do not', ['Not approved', 'Approved, but reduce the quantity', 'Can you approve this?', 'Rejected', 'Hold', '', '> Approved'].every((b) => !isApprovalReply(b)));
        check('reply: the quoted email is cut off, even when "wrote:" wraps', replyText('Looks fine\nOn Mon, 1 Dec 2026, X <x@y.test>\nwrote:\n> Approved') === 'Looks fine');

        const replyPr = await raisePr('Reply approval PR', 'GOODS', 1, 10);
        await settled();
        const ask = (await EmailMessage.findOne({ event: 'pr.approval', 'links.purchaseRequisition': replyPr._id, sendStatus: 'SENT' }))!;
        check('reply: the approval email tells the HOD they can reply "Approved"', /reply to this email with the word "Approved"/i.test(ask.bodyText) && ask.bodyText.includes('To approve, reply "Approved"'), ask.bodyText);
        const re = { subject: `Re: ${ask.subject}`, inReplyTo: ask.messageIdHeader };
        const forged = deliver({ ...re, from: 'IT HOD <hod.it@p2p.local>', body: 'Approved', verified: false });
        const otherHod = deliver({ ...re, from: 'Ops HOD <hod.ops@p2p.local>', body: 'Approved', verified: true });
        const doubt = deliver({ ...re, from: 'IT HOD <hod.it@p2p.local>', body: 'Not approved yet, call me', verified: true });
        await sync();
        const stillWaiting = await PurchaseRequisition.findById(replyPr._id);
        check('reply: an unverified "Approved" is refused, and says why', (await saved(forged))?.workflowAction?.result === 'REFUSED' && /verify the sender/.test((await saved(forged))?.workflowAction?.detail ?? ''));
        check('reply: an "Approved" from someone the email did not go to is refused', (await saved(otherHod))?.workflowAction?.result === 'REFUSED');
        check('reply: "Not approved" changes nothing and is answered as unclear', (await saved(doubt))?.workflowAction?.result === 'REFUSED' && /approve or reject/.test((await saved(doubt))?.workflowAction?.detail ?? '') && stillWaiting?.status === 'SUBMITTED');
        await settled();
        const refusedNote = await EmailMessage.findOne({ event: 'pr.reply-refused', dedupeKey: `pr.reply-refused:${(await saved(otherHod))!._id}` });
        check('reply: a refused "Approved" is answered, to its sender, with the reason', refusedNote?.sendStatus === 'SENT' && refusedNote.to[0].email === 'hod.ops@p2p.local' && /was not applied/.test(refusedNote.subject + refusedNote.bodyText) && /did not come from the approver/.test(refusedNote.bodyText), refusedNote?.bodyText);
        check('reply: each refused reply is answered once', (await EmailMessage.countDocuments({ event: 'pr.reply-refused', 'links.purchaseRequisition': replyPr._id })) === 3);
        const waitingCard = (await call('GET', `/requisitions/${replyPr._id}/journey`, t['hod.it'])).body;
        const waitingStep = waitingCard.steps?.find((st: { label: string }) => st.label === 'HOD approval');
        check('journey: the waiting approval says a reply was received but not applied, and why', /^Email reply received but not applied: \S/.test(waitingStep?.replyNotice ?? ''), waitingStep);
        const yes = deliver({ ...re, from: 'IT HOD <hod.it@p2p.local>', body: `Approved\n\nOn Tue, 1 Dec 2026 at 10:00, Pulse Save <office@hospital.test> wrote:\n> ${ask.bodyText.split('\n').join('\n> ')}`, verified: true });
        await sync();
        const approvedByMail = await PurchaseRequisition.findById(replyPr._id);
        check('reply: the HOD\u2019s "Approved" approves the PR, as the HOD', approvedByMail?.status === 'APPROVED' && String(approvedByMail.approvals[0].actedBy) === String(hodUser._id) && approvedByMail.approvals[0].remarks === 'Approved by email reply' && (await saved(yes))?.workflowAction?.result === 'APPLIED', approvedByMail?.approvals);
        check('reply: Procurement is told, as after the button, and the requester gets no extra email', (await settled()) && !(await EmailMessage.findOne({ event: 'pr.approved', 'links.purchaseRequisition': replyPr._id })) && !!(await EmailMessage.findOne({ event: 'pr.ready', 'links.purchaseRequisition': replyPr._id })));
        check('reply: the step records that it came by email', approvedByMail?.approvals[0].source === 'email');
        const byMailStep = async (who: string) => ((await call('GET', `/requisitions/${replyPr._id}/journey`, t[who])).body.steps ?? []).find((st: { label: string }) => st.label === 'HOD approval');
        const reqStep = await byMailStep('requester');
        check('journey: a completed approval says it was approved via email reply, by whom and when', reqStep?.state === 'done' && reqStep.approval?.source === 'email' && reqStep.approval.by === hodUser.name && !!reqStep.approval.at && !reqStep.approval.emailId && !reqStep.replyNotice, reqStep);
        const auditStep = await byMailStep('auditor');
        check('journey: Auditors get a link to the reply that approved it', auditStep?.approval?.emailId === String((await saved(yes))!._id), auditStep?.approval);
        const portalStep = ((await call('GET', `/requisitions/${flow.pr._id}/journey`, t.procurement)).body.steps ?? []).find((st: { label: string }) => st.label === 'HOD approval');
        check('journey: an approval given in Pulse Save says "in portal"', portalStep?.approval?.source === 'portal' && portalStep.approval.by === hodUser.name, portalStep?.approval);
        const mailView = (await call('GET', `/mail/${(await saved(yes))!._id}`, t.procurement)).body;
        check('reply: the Mailbox shows what the reply did', mailView.workflowAction?.result === 'APPLIED' && /Approved PR-/.test(mailView.workflowAction.detail), mailView.workflowAction);
        const again = deliver({ ...re, from: 'IT HOD <hod.it@p2p.local>', body: 'Approved', verified: true });
        await sync();
        check('reply: a second "Approved" changes nothing', (await saved(again))?.workflowAction?.result === 'REFUSED' && (await PurchaseRequisition.findById(replyPr._id))!.history.filter((h) => h.action === 'APPROVED').length === 1);

        // Rejection by reply: "Reject: <reason>"; a bare "Reject" asks for the reason
        const decide = (b: string) => replyDecision(b);
        check('reject: "Reject: reason", "Rejected - reason", "Reject, reason" all reject with the reason', (['Reject: budget exceeded', 'Rejected - budget exceeded', 'Reject, budget exceeded', 'rejected budget exceeded'] as const).every((b) => { const d = decide(b); return d?.kind === 'reject' && d.reason === 'budget exceeded'; }));
        check('reject: the reason stops at the sign-off and is capped', (() => { const d = decide('Reject: wrong model\nplease re-raise\n\nThanks,\nDr. Rao\nSent from my iPhone'); const long = decide(`Reject: ${'x'.repeat(900)}`); return d?.kind === 'reject' && d.reason === 'wrong model please re-raise' && long?.kind === 'reject' && long.reason.length === 500; })());
        check('reject: a bare "Reject", "Rejected?" and "Not approved" are unclear; other text is just an email', ['Reject', 'Rejected.', 'Rejected?', 'Not approved', 'No, not approving this'].every((b) => decide(b)?.kind === 'unclear') && [null, null, null].every((v, i) => decide(['Rejection noted, will check', 'Can we talk?', 'Approved, but reduce the quantity'][i]) === v));
        const rejectPr = await raisePr('Reply rejection PR', 'GOODS', 1, 10);
        await settled();
        const askReject = (await EmailMessage.findOne({ event: 'pr.approval', 'links.purchaseRequisition': rejectPr._id, sendStatus: 'SENT' }))!;
        check('reject: the approval email offers both replies', /"Approved" to approve it, or with "Reject: <your reason>"/.test(askReject.bodyText) && /reply "Reject: <your reason>"/.test(askReject.bodyText), askReject.bodyText);
        const reRej = { subject: `Re: ${askReject.subject}`, inReplyTo: askReject.messageIdHeader };
        const bare = deliver({ ...reRej, from: 'IT HOD <hod.it@p2p.local>', body: 'Rejected', verified: true });
        await sync();
        await settled();
        check('reject: a bare "Rejected" keeps the PR pending and asks for a reason', (await PurchaseRequisition.findById(rejectPr._id))?.status === 'SUBMITTED' && (await saved(bare))?.workflowAction?.result === 'REFUSED' && /needs a reason/.test((await EmailMessage.findOne({ dedupeKey: `pr.reply-refused:${(await saved(bare))!._id}` }))?.bodyText ?? ''));
        const bareStep = ((await call('GET', `/requisitions/${rejectPr._id}/journey`, t['hod.it'])).body.steps ?? []).find((st: { label: string }) => st.label === 'HOD approval');
        check('reject: the card says the reply was not applied', /not applied: a rejection needs a reason/.test(bareStep?.replyNotice ?? ''), bareStep);
        const outsider = deliver({ ...reRej, from: 'Ops HOD <hod.ops@p2p.local>', body: 'Reject: not needed', verified: true });
        await sync();
        check('reject: a "Reject" from someone the email did not go to is refused', (await saved(outsider))?.workflowAction?.result === 'REFUSED' && (await PurchaseRequisition.findById(rejectPr._id))?.status === 'SUBMITTED');
        const no = deliver({ ...reRej, from: 'IT HOD <hod.it@p2p.local>', body: `Rejected - over budget this quarter\n\nThanks,\nHarish\n\nOn Tue, 1 Dec 2026 at 10:00, Pulse Save <office@hospital.test> wrote:\n> ${askReject.bodyText.split('\n').join('\n> ')}`, verified: true });
        await sync();
        const rejectedByMail = await PurchaseRequisition.findById(rejectPr._id);
        check('reject: the HOD\u2019s "Rejected - reason" rejects the PR as the HOD, with that reason, from email', rejectedByMail?.status === 'REJECTED' && rejectedByMail.approvals[0].status === 'REJECTED' && rejectedByMail.approvals[0].remarks === 'over budget this quarter' && rejectedByMail.approvals[0].source === 'email' && String(rejectedByMail.approvals[0].actedBy) === String(hodUser._id) && (await saved(no))?.workflowAction?.kind === 'PR_REJECTION' && (await saved(no))?.workflowAction?.result === 'APPLIED', rejectedByMail?.approvals);
        await settled();
        const toRequester = await EmailMessage.findOne({ event: 'pr.rejected', 'links.purchaseRequisition': rejectPr._id });
        check('reject: the requester is emailed the reason', !!toRequester && toRequester.to.some((a) => a.email === 'requester@p2p.local') && toRequester.bodyText.includes('Reason: over budget this quarter'), toRequester?.bodyText);
        const rejStep = async (who: string) => ((await call('GET', `/requisitions/${rejectPr._id}/journey`, t[who])).body.steps ?? []).find((st: { label: string }) => st.label === 'PR raised');
        const reqRej = await rejStep('requester');
        check('reject: the card shows rejected via email reply, by whom, when and why', reqRej?.approval?.decision === 'rejected' && reqRej.approval.source === 'email' && reqRej.approval.by === hodUser.name && reqRej.approval.reason === 'over budget this quarter' && !reqRej.approval.emailId, reqRej);
        check('reject: Auditors get a link to the rejecting reply', (await rejStep('auditor'))?.approval?.emailId === String((await saved(no))!._id));

        // "Send follow-up" on a waiting approval: Requester, Procurement and Admin, once an hour
        const nudgePr = await raisePr('Follow-up PR', 'GOODS', 1, 10);
        await settled();
        const hodStepOf = async (who: string, id = nudgePr._id) => ((await call('GET', `/requisitions/${id}/journey`, t[who])).body.steps ?? []).find((st: { label: string }) => st.label === 'HOD approval');
        check('follow-up: offered to the requester and Admin on the waiting approval, not to the HOD', (await hodStepOf('requester'))?.followUp?.canSend === true && (await hodStepOf('admin'))?.followUp?.canSend === true && !(await hodStepOf('hod.it'))?.followUp);
        check('follow-up: the HOD and vendors cannot send one', (await call('POST', `/requisitions/${nudgePr._id}/follow-up`, t['hod.it'])).status === 403 && (await call('POST', `/requisitions/${nudgePr._id}/follow-up`, t.vendor1)).status === 403);
        const nudge = await call('POST', `/requisitions/${nudgePr._id}/follow-up`, t.requester);
        const reminder = await EmailMessage.findOne({ event: 'pr.approval', 'links.purchaseRequisition': nudgePr._id, dedupeKey: /:reminder:/ });
        check('follow-up: sends the approver a reminder with both reply options', nudge.status === 200 && reminder?.sendStatus === 'SENT' && reminder.subject.startsWith('Reminder:') && reminder.to.some((a) => a.email === 'hod.it@p2p.local') && /Why: This is a reminder/.test(reminder.bodyText) && reminder.bodyText.includes('"Reject: <your reason>"'), { status: nudge.status, body: nudge.body, reminder: reminder?.subject });
        const again2 = await call('POST', `/requisitions/${nudgePr._id}/follow-up`, t.procurement);
        check('follow-up: a second one within the hour is blocked', again2.status === 429 && /^Follow-up already sent\. Try again in \d+ min\.$/.test(again2.body.message ?? '') && (await EmailMessage.countDocuments({ 'links.purchaseRequisition': nudgePr._id, dedupeKey: /:reminder:/ })) === 1, again2.body);
        const loggedStep = await hodStepOf('hod.it');
        check('follow-up: the card shows when it was sent, to everyone', !!loggedStep?.followUp?.lastAt && loggedStep.followUp.canSend === false && !!(await hodStepOf('admin'))?.followUp?.nextAt, loggedStep?.followUp);
        await PurchaseRequisition.updateOne({ _id: nudgePr._id }, { $set: { 'approvals.0.lastReminderAt': new Date(Date.now() - 61 * 60_000) } });
        check('follow-up: allowed again after the hour, and Procurement can send it', (await call('POST', `/requisitions/${nudgePr._id}/follow-up`, t.procurement)).status === 200);
        const viaReminder = deliver({ subject: `Re: ${reminder!.subject}`, inReplyTo: reminder!.messageIdHeader, from: 'IT HOD <hod.it@p2p.local>', body: 'Approved', verified: true });
        await sync();
        check('follow-up: "Approved" in reply to the reminder approves', (await PurchaseRequisition.findById(nudgePr._id))?.status === 'APPROVED' && (await saved(viaReminder))?.workflowAction?.result === 'APPLIED');
        check('follow-up: gone once approved, and refused', !(await hodStepOf('admin'))?.followUp && (await call('POST', `/requisitions/${nudgePr._id}/follow-up`, t.procurement)).status === 422);
        check('follow-up: gone once rejected, and refused', !((await call('GET', `/requisitions/${rejectPr._id}/journey`, t.procurement)).body.steps ?? []).some((st: { followUp?: unknown }) => st.followUp) && (await call('POST', `/requisitions/${rejectPr._id}/follow-up`, t.requester)).status === 422);

        // Bidding closes by itself when its time is up
        const shortPr = await approvedPr('Auto close PR', 'GOODS', 1, 10);
        const shortRfq = await publishedRfq('Auto close RFQ', shortPr._id, { closeAt: new Date(Date.now() + 1500).toISOString() });
        await placeBid(shortRfq, 'vendor1', 9);
        await sleep(1700);
        const lateBid = await placeBid(shortRfq, 'vendor2', 8);
        const closedView = (await call('GET', `/sourcing/rfqs/${shortRfq._id}`, t.procurement)).body;
        check('auction: once the timer ends no bid is taken and the RFQ is closed by itself', lateBid.status >= 400 && closedView.status === 'CLOSED', { late: lateBid.status, status: closedView.status });
        check('auction: closing again finds nothing to do', (await closeExpiredRfqs()) === 0);

        // The winner hears straight away
        const docFlow = await acceptedPo('Doc capture syringes', 'GOODS', 1, 50);
        await settled();
        check('award: the winning vendor is emailed', !!(await EmailMessage.findOne({ 'links.purchaseOrder': docFlow.po._id, event: { $in: ['rfq.awarded', 'po.issued'] }, 'to.email': vendor1Email })));

        // The PO document, from the PO system (an address the Admin lists as internal) to the vendor, the system in CC
        await IntegrationSettings.updateOne({ key: 'default' }, { $push: { knownAddresses: { label: 'PO system', category: 'INTERNAL', email: 'erp@hospital.test', active: true } } });
        const pdf = (filename: string) => [{ filename, mimeType: 'application/pdf', size: 4096 }];
        const storeEmail = (await User.findOne({ role: 'STORE' }))!.email;
        const poDoc = deliver({ from: 'Hospital ERP <erp@hospital.test>', to: vendor1Email, cc: 'office@hospital.test', subject: `Purchase Order 4471 for ${docFlow.pr.prNumber}`, body: 'Please find the purchase order attached.', verified: true, attachments: pdf('PO_4471.pdf') });
        const poToNobody = deliver({ from: 'Hospital ERP <erp@hospital.test>', to: 'someone@else.test', cc: 'office@hospital.test', subject: `Purchase Order 4472 for ${docFlow.pr.prNumber}`, body: 'Attached.', verified: true, attachments: pdf('PO_4472.pdf') });
        const grnDoc = deliver({ from: `Store <${storeEmail}>`, to: 'requester@p2p.local', cc: 'office@hospital.test', subject: `GRN for ${docFlow.po.poNumber}`, body: 'Goods received in full.', verified: true, attachments: pdf('GRN-889.pdf') });
        const vagueInvoice = deliver({ from: `TechNova <${vendor1Email}>`, cc: 'office@hospital.test', subject: 'Final invoice 889', body: 'Please find our invoice.', verified: true, attachments: pdf('invoice-889.pdf') });
        const wrongVendor = deliver({ from: `Other vendor <${(await Vendor.findById(vendor2))!.email}>`, subject: `Invoice for ${docFlow.po.poNumber}`, body: 'Invoice attached.', verified: true, attachments: pdf('inv.pdf') });
        const twoOrders = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Invoice for ${docFlow.po.poNumber} and ${flow.po.poNumber}`, body: 'Both invoices.', verified: true, attachments: pdf('inv2.pdf') });
        const unverified = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Invoice for ${docFlow.po.poNumber}`, body: 'Invoice attached.', verified: false, attachments: pdf('inv3.pdf') });
        const proforma = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Proforma invoice for ${docFlow.po.poNumber}`, body: 'Advance.', verified: true, attachments: pdf('pi.pdf') });
        const noFile = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Invoice for ${docFlow.po.poNumber}`, body: 'Invoice to follow.', verified: true });
        await sync();
        const docOf = async (id: string) => (await saved(id))?.document;
        check('documents: the PO from the PO system, sent to the vendor, is attached to its PR\u2019s PO', (await docOf(poDoc))?.type === 'PO' && String((await docOf(poDoc))?.purchaseOrder) === String(docFlow.po._id) && String((await saved(poDoc))?.links?.purchaseRequisition) === String(docFlow.pr._id), await docOf(poDoc));
        check('documents: a PO not sent to the order\u2019s vendor is not attached', !(await docOf(poToNobody)));
        check('documents: the Store\u2019s GRN is attached to the same PO', (await docOf(grnDoc))?.type === 'GRN' && String((await docOf(grnDoc))?.purchaseOrder) === String(docFlow.po._id));
        check('documents: an invoice without a number, from a vendor with several open orders, waits for a person', !(await docOf(vagueInvoice)));
        check('documents: an invoice from another vendor is never attached to this PO', !(await docOf(wrongVendor)));
        check('documents: an email naming two orders is not attached to either', !(await docOf(twoOrders)));
        check('documents: an unverified sender, a pro-forma and an email with no file are not attached', !(await docOf(unverified)) && !(await docOf(proforma)) && !(await docOf(noFile)));
        check('documents: not flagged for Finance until all three are in', !(await PurchaseOrder.findById(docFlow.po._id))?.documentReview?.readyAt);
        const finalInvoice = deliver({ from: `TechNova <${vendor1Email}>`, cc: 'office@hospital.test', subject: 'Final invoice 890', body: `Please find our final invoice against ${docFlow.po.poNumber}.\n\nOn Mon, someone wrote:\n> PO-1999-00001`, verified: true, attachments: pdf('invoice-890.pdf') });
        await sync();
        check('documents: the vendor\u2019s final invoice, numbered in its text, is attached', (await docOf(finalInvoice))?.type === 'INVOICE' && String((await docOf(finalInvoice))?.purchaseOrder) === String(docFlow.po._id));
        // Phase 96: an emailed invoice waits for its buyer's review, so Finance is not flagged yet
        check('documents: not flagged for Finance while the emailed invoice awaits review', !(await PurchaseOrder.findById(docFlow.po._id))?.documentReview?.readyAt);
        check('documents: Finance is not emailed yet', (await settled()) && (await EmailMessage.countDocuments({ event: 'po.documents', 'links.purchaseOrder': docFlow.po._id })) === 0);
        const side = await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.finance);
        check('documents: Finance sees the three side by side', side.status === 200 && side.body.PO.length === 1 && side.body.GRN.length === 1 && side.body.INVOICE.length === 1 && side.body.PO[0].attachments[0].filename === 'PO_4471.pdf', side.body);
        const byPr = await call('GET', `/mail/documents?pr=${docFlow.pr._id}`, t.requester);
        check('documents: the requester sees them on their PR', byPr.status === 200 && byPr.body?.purchaseOrder.poNumber === docFlow.po.poNumber && byPr.body.INVOICE.length === 1, byPr.body);
        check('documents: a vendor cannot see them', (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.vendor1)).status === 403);
        const file = await raw(`/mail/${(await saved(grnDoc))!._id}/attachments/${(await saved(grnDoc))!.attachments[0]._id}`, t.finance);
        check('documents: Finance can download each file', file.status === 200 && file.bytes.length > 0);
        const journeyCard = (await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t.requester)).body;
        check('documents: the journey card counts them', journeyCard.documents?.po === 1 && journeyCard.documents.grn === 0 && journeyCard.documents.grnEmailed === 1 && journeyCard.documents.invoice === 1 && journeyCard.documents.ready === false, journeyCard.documents);

        // Phase 89: a PO emailed before the PO existed is picked up once the vendor is selected
        const earlyPr = await approvedPr('Early PO email', 'GOODS', 1, 40);
        const earlyRfq = await publishedRfq('Early PO email RFQ', earlyPr._id);
        const earlyBid = await placeBid(earlyRfq, 'vendor1', 40);
        const earlyDoc = deliver({ from: 'Hospital ERP <erp@hospital.test>', to: vendor1Email, cc: 'office@hospital.test', subject: `Purchase Order for ${earlyPr.prNumber}`, body: 'Attached.', verified: true, attachments: pdf('pulse PO.pdf') });
        await sync();
        check('documents: a PO email before the PO exists waits', !(await docOf(earlyDoc)));
        await call('POST', `/sourcing/rfqs/${earlyRfq._id}/close`, t.procurement);
        const earlyAward = await call('POST', `/sourcing/rfqs/${earlyRfq._id}/award`, t.procurement, { bidId: earlyBid.body._id });
        let rechecked = false;
        for (let i = 0; i < 30 && !rechecked; i++) { await sleep(100); rechecked = String((await docOf(earlyDoc))?.purchaseOrder) === String(earlyAward.body.po?._id); }
        check('documents: once the PO is created the waiting email is set to Document PO', rechecked && (await docOf(earlyDoc))?.type === 'PO', await docOf(earlyDoc));
        await settled();

        // Phase 89: "Send PO for approval to" — above the creator's limit, with several buyers who can approve it
        const procUser = (await User.findOne({ email: 'procurement@p2p.local' }))!;
        const ownLimit = procUser.doaLimit;
        await User.updateOne({ _id: procUser._id }, { $set: { doaLimit: 50 } });
        const buyerA = await User.create({ name: 'Anand Buyer', email: 'procurement3@p2p.local', password: PASSWORD, role: 'PROCUREMENT', doaLimit: 100_000 });
        const buyerB = await User.create({ name: 'Bela Buyer', email: 'procurement4@p2p.local', password: PASSWORD, role: 'PROCUREMENT', doaLimit: 100_000 });
        t.procurement3 = await login('procurement3');
        t.procurement4 = await login('procurement4');
        const bigPr = await approvedPr('Approver choice monitor', 'GOODS', 1, 80);
        const bigRfq = await publishedRfq('Approver choice RFQ', bigPr._id);
        const bigBid = await placeBid(bigRfq, 'vendor1', 80);
        await call('POST', `/sourcing/rfqs/${bigRfq._id}/close`, t.procurement);
        const choices = (await call('GET', `/sourcing/rfqs/${bigRfq._id}/award-approvers?bidId=${bigBid.body._id}`, t.procurement)).body;
        check('PO approver: both buyers who can approve it are offered, not its creator', choices.needsApproval === true && choices.role === 'PROCUREMENT' && choices.approvers.map((a: any) => a.name).join() === 'Anand Buyer,Bela Buyer', choices);
        check('PO approver: a vendor cannot list them', (await call('GET', `/sourcing/rfqs/${bigRfq._id}/award-approvers?bidId=${bigBid.body._id}`, t.vendor1)).status === 403);
        check('PO approver: someone who cannot approve it is refused', (await call('POST', `/sourcing/rfqs/${bigRfq._id}/award`, t.procurement, { bidId: bigBid.body._id, approverId: String(procUser._id) })).status === 422);
        const chosenAward = await call('POST', `/sourcing/rfqs/${bigRfq._id}/award`, t.procurement, { bidId: bigBid.body._id, approverId: String(buyerB._id) });
        const chosenPo = chosenAward.body.po;
        const waitingLevel = chosenPo?.approvals.find((a: any) => a.status === 'PENDING');
        check('PO approver: the chosen buyer is recorded on the waiting level', chosenPo?.status === 'PENDING_APPROVAL' && String(waitingLevel?.assignedTo) === String(buyerB._id), chosenPo?.approvals);
        await settled();
        const approvalMail = await EmailMessage.find({ event: 'po.approval', 'links.purchaseOrder': chosenPo._id });
        check('PO approver: the approval email goes to the chosen buyer only, by name', approvalMail.length === 1 && approvalMail[0].to.map((r) => r.email).join() === 'procurement4@p2p.local' && approvalMail[0].audienceLabel === 'Bela Buyer' && /chosen to approve/.test(approvalMail[0].bodyText ?? ''), approvalMail.map((m) => [m.to, m.audienceLabel]));
        const approvalStep = ((await call('GET', '/journey', t.procurement)).body.tracks as any[]).find((tr) => tr.prId === String(bigPr._id))?.steps.find((s: any) => s.label === 'PO generated');
        check('PO approver: the card says the approval email was sent to them', !!approvalStep?.emails?.some((e: any) => e.what === 'PO approval email' && e.to === 'Bela Buyer' && e.state === 'sent'), approvalStep);
        // The award email names the vendor, and the vendor sees it under their own step name
        const awardStep = ((await call('GET', '/journey', t.procurement)).body.tracks as any[]).find((tr) => tr.prId === String(bigPr._id))?.steps.find((s: any) => s.label === 'Vendor selected');
        check('award: staff see the award email named after the vendor', !!awardStep?.emails?.some((e: any) => e.what === 'Award email' && e.to === 'TechNova Systems Pvt Ltd' && e.state === 'sent'), awardStep);
        const v1Me = (await call('GET', '/auth/me', t.vendor1)).body;
        const vendorAward = (await attachEmails([{ id: 'x', reference: 'x', title: 'x', message: '', yourAction: false, startedAt: new Date(), rfqId: String(bigRfq._id), poId: String(chosenPo._id), steps: [{ label: 'Selected by the buyer', status: '', state: 'done' }] } as any], { ...v1Me, id: v1Me._id, vendor: vendor1 }))[0];
        check('award: the vendor sees it under "Selected by the buyer"', !!vendorAward.steps[0].emails?.some((e: any) => e.what === 'Award email'), vendorAward.steps);
        check('PO approver: the other buyer cannot approve it', (await call('POST', `/purchase-orders/${chosenPo._id}/approve`, t.procurement3, {})).status === 403);
        // Phase 121: the lock card names the approver, and the creator (or Admin) can reassign it, never to themselves
        const listedPo = ((await call('GET', '/purchase-orders', t.procurement)).body as any[]).find((p) => p._id === String(chosenPo._id));
        check('reassign: the PO list names who holds the approval', listedPo?.pendingApprover?.name === 'Bela Buyer' && listedPo.pendingApprover.email === 'procurement4@p2p.local', listedPo?.pendingApprover);
        const reassignChoices = await call('GET', `/purchase-orders/${chosenPo._id}/approvers`, t.procurement);
        check('reassign: the creator is offered the eligible buyers, never themselves', reassignChoices.status === 200 && reassignChoices.body.approvers.map((a: any) => a.name).join() === 'Anand Buyer,Bela Buyer' && reassignChoices.body.current === String(buyerB._id), reassignChoices.body);
        check('reassign: another buyer (not the creator) cannot list or reassign', (await call('GET', `/purchase-orders/${chosenPo._id}/approvers`, t.procurement3)).status === 403 && (await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.procurement3, { approverId: String(buyerA._id) })).status === 403);
        check('reassign: the creator cannot reassign it to themselves', (await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.procurement, { approverId: String(procUser._id) })).status === 422);
        check('reassign: not to the person who already holds it', (await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.procurement, { approverId: String(buyerB._id) })).status === 422);
        const reassigned = await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.procurement, { approverId: String(buyerA._id) });
        check('reassign: the waiting level now goes to the new buyer', reassigned.status === 200 && String(reassigned.body.approvals.find((a: any) => a.status === 'PENDING')?.assignedTo) === String(buyerA._id), reassigned.body?.approvals);
        await settled();
        const reassignMail = await EmailMessage.find({ event: 'po.approval', 'links.purchaseOrder': chosenPo._id }).sort({ createdAt: 1 });
        check('reassign: the approval request is emailed to the new approver', reassignMail.length === 2 && reassignMail[1].to.map((r) => r.email).join() === 'procurement3@p2p.local', reassignMail.map((m) => m.to));
        const { AuditLog: ReassignAudit } = await import('../src/models/AuditLog');
        const reassignLog = await ReassignAudit.findOne({ path: new RegExp(`${chosenPo._id}/reassign-approver$`), statusCode: 200, actorEmail: 'procurement@p2p.local' });
        check('reassign: the audit trail records who, from whom and to whom', !!reassignLog && reassignLog.actorEmail === 'procurement@p2p.local' && /from Bela Buyer \(procurement4@p2p\.local\) to Anand Buyer \(procurement3@p2p\.local\)/.test(reassignLog.remarks ?? '') && !!reassignLog.at, reassignLog);
        check('reassign: the previous approver can no longer approve it', (await call('POST', `/purchase-orders/${chosenPo._id}/approve`, t.procurement4, {})).status === 403);
        // Admin may reassign too; send it back to the originally chosen buyer for the checks below
        const adminBack = await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.admin, { approverId: String(buyerB._id) });
        await settled();
        check('reassign: Admin can reassign, and the new approver is emailed again', adminBack.status === 200 && (await EmailMessage.countDocuments({ event: 'po.approval', 'links.purchaseOrder': chosenPo._id, 'to.email': 'procurement4@p2p.local' })) === 2);
        // Phase 123: an approver whose address cannot receive mail (as on live demo accounts) is reported, not silent
        setSkipReservedAddresses(true);
        const toUndeliverable = await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.procurement, { approverId: String(buyerA._id) });
        const undeliverableNote = (JSON.parse(decodeURIComponent(toUndeliverable.headers.get('x-sent-emails') ?? '%5B%5D')) as { message?: string; failed?: boolean }[]).find((n) => n.message);
        check('reassign toast: an address that cannot receive mail is reported to the sender', toUndeliverable.status === 200 && undeliverableNote?.failed === true && undeliverableNote.message!.startsWith(`PO approval mail NOT sent to Anand Buyer for ${chosenPo.poNumber}`) && /cannot receive mail/.test(undeliverableNote.message!), undeliverableNote);
        await settled();
        setSkipReservedAddresses(false);
        await call('POST', `/purchase-orders/${chosenPo._id}/reassign-approver`, t.procurement, { approverId: String(buyerB._id) });
        await settled();
        // Phase 122: the approval email carries the PO PDF, its creator and how to reply; the sender is told who got it
        const poMails = await EmailMessage.find({ event: 'po.approval', 'links.purchaseOrder': chosenPo._id }).sort({ createdAt: 1 });
        const latestAsk = poMails[poMails.length - 1];
        check('po approval email: the PO PDF is attached', latestAsk.sendStatus === 'SENT' && (latestAsk.outAttachments ?? []).some((f) => f.mimeType === 'application/pdf' && f.name.includes(chosenPo.poNumber)), latestAsk.outAttachments);
        check('po approval email: says who sent it, the PO and title, the amount and how to reply', /Sent for approval by: /.test(latestAsk.bodyText ?? '') && (latestAsk.bodyText ?? '').includes(`${chosenPo.poNumber} — Approver choice RFQ`) && /reply to this email with "Approved"/.test(latestAsk.bodyText ?? '') && !/does not approve it/.test(latestAsk.bodyText ?? ''), latestAsk.bodyText);
        const toastNote = (r: Res) => (JSON.parse(decodeURIComponent(r.headers.get('x-sent-emails') ?? '%5B%5D')) as { message?: string }[]).map((n) => n.message).filter(Boolean);
        check('po approval toast: the sender is told "PO approval mail sent to <name> for <PO>"', toastNote(adminBack).includes(`PO approval mail sent to Bela Buyer for ${chosenPo.poNumber}`), toastNote(adminBack));
        const apiDepts = (await call('GET', `/purchase-orders/${chosenPo._id}/approvers`, t.procurement)).body;
        check('reassign: approvers and the current one carry their department (or null)', 'department' in apiDepts.approvers[0] && apiDepts.currentApprover?.name === 'Bela Buyer' && 'department' in apiDepts.currentApprover, apiDepts);
        // Replies: the creator, an unverified sender and the earlier (reassigned-away) approver are refused
        const olderAsk = poMails.find((m) => m.to.some((x) => x.email === 'procurement3@p2p.local'))!;
        const replyPo = (ask: any, from: string, body: string, verified = true) => deliver({ from, subject: `Re: ${ask.subject}`, body, verified, inReplyTo: ask.messageIdHeader, threadId: ask.gmailThreadId });
        const fromCreator = replyPo(latestAsk, `Buyer <procurement@p2p.local>`, 'Approved');
        const poUnverified = replyPo(latestAsk, `Bela Buyer <procurement4@p2p.local>`, 'Approved', false);
        const fromOld = replyPo(olderAsk, `Anand Buyer <procurement3@p2p.local>`, 'Approved');
        await sync();
        await settled();
        check('po reply: the PO creator’s "Approved" is refused', (await saved(fromCreator))?.workflowAction?.result === 'REFUSED' && /creator/.test((await saved(fromCreator))?.workflowAction?.detail ?? ''), (await saved(fromCreator))?.workflowAction);
        check('po reply: an unverified sender is refused', (await saved(poUnverified))?.workflowAction?.result === 'REFUSED');
        check('po reply: the reassigned-away approver’s reply is refused', (await saved(fromOld))?.workflowAction?.result === 'REFUSED', (await saved(fromOld))?.workflowAction);
        check('po reply: nothing was approved by those', (await PurchaseOrder.findById(chosenPo._id))?.status === 'PENDING_APPROVAL');
        const yesPo = replyPo(latestAsk, `Bela Buyer <procurement4@p2p.local>`, 'Approved\n\nThanks');
        await sync();
        await settled();
        const afterYes = (await PurchaseOrder.findById(chosenPo._id))!;
        const yesStep = afterYes.approvals.find((a) => String(a.actedBy) === String(buyerB._id));
        check('po reply: the assigned approver’s "Approved" approves it as them and the PO is issued', afterYes.status === 'ISSUED' && yesStep?.remarks === 'Approved via email' && (await saved(yesPo))?.workflowAction?.result === 'APPLIED' && (await saved(yesPo))?.workflowAction?.kind === 'PO_APPROVAL', afterYes.approvals);
        const { AuditLog: PoReplyAudit } = await import('../src/models/AuditLog');
        check('po reply: the emailed approval is in the audit trail', !!(await PoReplyAudit.findOne({ action: 'approve-email', entityId: String(chosenPo._id), actorEmail: 'procurement4@p2p.local' })));
        const poAgain = replyPo(latestAsk, `Bela Buyer <procurement4@p2p.local>`, 'Approved');
        await sync();
        check('po reply: a second reply after it was applied changes nothing', (await saved(poAgain))?.workflowAction?.result === 'REFUSED' && (await PurchaseOrder.findById(chosenPo._id))?.status === 'ISSUED');
        await settled();
        // "Rejected" (no reason needed) ends a PO, and its creator is emailed
        const rejPr = await approvedPr('Reply reject monitor', 'GOODS', 1, 80);
        const rejRfq = await publishedRfq('Reply reject RFQ', rejPr._id);
        const rejBid = await placeBid(rejRfq, 'vendor1', 80);
        await call('POST', `/sourcing/rfqs/${rejRfq._id}/close`, t.procurement);
        const rejPo = (await call('POST', `/sourcing/rfqs/${rejRfq._id}/award`, t.procurement, { bidId: rejBid.body._id, approverId: String(buyerB._id) })).body.po;
        await settled();
        const rejAsk = (await EmailMessage.findOne({ event: 'po.approval', 'links.purchaseOrder': rejPo._id }))!;
        const noPo = replyPo(rejAsk, `Bela Buyer <procurement4@p2p.local>`, 'Rejected');
        await sync();
        await settled();
        const afterNo = (await PurchaseOrder.findById(rejPo._id))!;
        check('po reply: "Rejected" rejects the PO, logged as "Rejected via email"', afterNo.status === 'REJECTED' && afterNo.approvals.some((a) => a.status === 'REJECTED' && a.remarks === 'Rejected via email') && (await saved(noPo))?.workflowAction?.kind === 'PO_REJECTION', afterNo.approvals);
        const rejectedMail = await EmailMessage.findOne({ event: 'po.rejected', 'links.purchaseOrder': rejPo._id });
        check('po reply: the PO creator is emailed that it was rejected', !!rejectedMail && rejectedMail.to.map((x) => x.email).join() === 'procurement@p2p.local' && /Bela Buyer rejected/.test(rejectedMail.bodyText ?? ''), rejectedMail?.to);
        await call('POST', `/purchase-orders/${rejPo._id}/cancel`, t.procurement, { reason: 'Rejected by approver' });
        await User.updateOne({ _id: procUser._id }, { $set: { doaLimit: ownLimit } });
        await User.deleteMany({ _id: { $in: [buyerA._id, buyerB._id] } });

        // Phase 94/96: an emailed invoice is checked by OCR and waits on the Invoice step for its buyer's review
        const emailedInvoice = (await saved(finalInvoice))!;
        const poTotal = (await PurchaseOrder.findById(docFlow.po._id))!.grandTotal;
        const setOcrOn = (id: unknown, ocr: object) => EmailMessage.updateOne({ _id: id }, { $set: { ocr: { confidence: 'high', filename: 'x.pdf', at: new Date(), referenceIds: [], ...ocr } } });
        const setOcr = (ocr: object) => setOcrOn(emailedInvoice._id, ocr);
        const invoiceStepNow = async (who = 'requester') => (await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t[who])).body.steps.find((st: any) => st.label === 'Invoice');
        const rowNow = async (who = 'vendor1') => ((await call('GET', '/purchase-orders', t[who])).body as any[]).find((p) => p._id === String(docFlow.po._id));
        const unread = await invoiceStepNow();
        const buyerName = (await call('GET', '/auth/me', t.procurement)).body.name as string;
        check('invoice check: not read by OCR yet, the step waits for review with "Needs review"', unread?.state === 'current' && unread.status === `Invoice received via email · awaiting review at Procurement (${buyerName})` && /^Needs review/.test(unread.invoiceEmailNote ?? ''), unread);
        // Phase 98: the reviewer is asked to act; others (Admin too) are told it waits on Procurement (the buyer), never on Admin
        const buyerSees = await invoiceStepNow('procurement');
        check('owner text: the PO\u2019s buyer sees it as theirs to review, without "at"', buyerSees?.status === 'Invoice received via email · awaiting review' && buyerSees.invoiceAwaiting === true, buyerSees);
        const adminJourney = (await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t.admin)).body;
        const adminSees = adminJourney.steps.find((st: any) => st.label === 'Invoice');
        check('owner text: Admin sees it awaiting review at Procurement (the buyer), not as their own', adminSees?.status === `Invoice received via email · awaiting review at Procurement (${buyerName})` && !/Admin/.test(adminSees.status) && adminJourney.yourAction !== true, { status: adminSees?.status, yourAction: adminJourney.yourAction });
        check('owner text: Admin\u2019s "Open task" can open the review panel (the step says an emailed invoice waits)', adminSees?.invoiceAwaiting === true && !!adminJourney.poId, { invoiceAwaiting: adminSees?.invoiceAwaiting, poId: adminJourney.poId });
        check('summary line: the card\u2019s top line names the buyer too, never Admin', adminJourney.message === `Emailed invoice awaiting review at Procurement (${buyerName})`, adminJourney.message);
        check('owner text: other staff see the buyer named too', (await invoiceStepNow('finance'))?.status === `Invoice received via email · awaiting review at Procurement (${buyerName})`);
        const pendingRows = ((await call('GET', '/purchase-orders?view=active', t.finance)).body as any[]).filter((p) => p.invoiceEmail?.awaiting);
        check('/invoices: Finance can list the emailed invoices awaiting review', pendingRows.some((p) => p._id === String(docFlow.po._id)), pendingRows.map((p) => p.poNumber));
        const vendorRowNow = await rowNow();
        check('invoice check: the vendor\u2019s PO row says only that it awaits review, and (Phase 112) no duplicate Submit Invoice', vendorRowNow?.invoiceEmail?.awaiting === true && !vendorRowNow.invoiceEmail.note && vendorRowNow.canInvoice === false, vendorRowNow?.invoiceEmail);
        check('invoice check: staff see why on the PO row', /^Needs review/.test((await rowNow('procurement'))?.invoiceEmail?.note ?? ''));
        await setOcr({ documentType: 'INVOICE', referenceIds: ['PO-1999-00001'], grandTotal: poTotal });
        check('invoice check: another PO number is an "Invoice mismatch"', /^Invoice mismatch: it names PO-1999-00001/.test((await invoiceStepNow())?.invoiceEmailNote ?? ''));
        await setOcr({ documentType: 'INVOICE', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal + 500 });
        check('invoice check: a total other than what is left to bill is a mismatch', /^Invoice mismatch: total .* remaining billable/.test((await invoiceStepNow())?.invoiceEmailNote ?? ''));
        await setOcr({ documentType: 'QUOTE', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal });
        check('invoice check: a document that is not an invoice is a mismatch', /not an invoice/.test((await invoiceStepNow())?.invoiceEmailNote ?? ''));
        await setOcr({ documentType: 'INVOICE', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal, vendorName: 'Acme Medical Supplies' });
        check('invoice check: an invoice issued by someone else is a mismatch', /issued by Acme/.test((await invoiceStepNow())?.invoiceEmailNote ?? ''));
        await setOcr({ documentType: 'INVOICE', documentNumber: 'TN-890', documentDate: '2026-12-20', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal + 0.4, vendorName: 'TechNova Systems Pvt. Ltd.' });
        check('invoice check: verified (rounding allowed), there is no caption, and it still waits for review', !(await invoiceStepNow())?.invoiceEmailNote && (await invoiceStepNow())?.state === 'current');

        // The review panel: PO, GRN and invoice, each with what OCR read and a match / flag banner
        await setOcrOn((await saved(poDoc))!._id, { documentType: 'PO', referenceIds: ['PO-1999-00002'], grandTotal: poTotal });
        await setOcrOn((await saved(grnDoc))!._id, { documentType: 'GRN', referenceIds: [docFlow.po.poNumber] });
        const panel = (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.procurement)).body;
        check('review panel: a matching invoice says "Matched with" its PO, with a neutral note while no GRN is recorded', panel.INVOICE[0].check.matched === `Matched with ${docFlow.po.poNumber}` && panel.INVOICE[0].check.notes.includes('GRN not received yet') && !panel.INVOICE[0].check.flags.length, panel.INVOICE[0].check);
        check('review panel: it shows what OCR read, for the form', panel.INVOICE[0].ocr?.documentNumber === 'TN-890' && panel.INVOICE[0].ocr.documentDate === '2026-12-20', panel.INVOICE[0].ocr);
        check('review panel: a PO naming another PO number is flagged', panel.PO[0].check.flags.includes('Flag: PO number mismatch (PO-1999-00002)') && !panel.PO[0].check.matched, panel.PO[0].check);
        check('review panel: a GRN for this PO matches', panel.GRN[0].check.matched === `Matched with ${docFlow.po.poNumber}`, panel.GRN[0].check);
        check('review panel: the PO\u2019s buyer may review it, with the open lines to bill', panel.INVOICE[0].canReview === true && panel.lines.length === 1 && panel.purchaseOrder.billable === poTotal, { canReview: panel.INVOICE[0].canReview, lines: panel.lines });
        check('review panel: Finance may not review it', (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.finance)).body.INVOICE[0].canReview === false);
        await setOcr({ documentType: 'INVOICE', documentNumber: 'TN-890', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal + 300, vendorName: 'Other Traders' });
        const flaggedPanel = (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.procurement)).body.INVOICE[0].check;
        check('review panel: a different total and vendor are flagged at the top', flaggedPanel.flags.some((f: string) => /^Flag: Total .* ≠ remaining billable PO/.test(f)) && flaggedPanel.flags.includes('Flag: Vendor mismatch (Other Traders)') && !flaggedPanel.matched, flaggedPanel);
        await EmailMessage.updateOne({ _id: (await saved(vagueInvoice))!._id }, { $set: { document: { type: 'INVOICE', purchaseOrder: docFlow.po._id, source: 'manual', at: new Date(Date.now() - 60_000), by: null }, ocr: { documentType: 'INVOICE', confidence: 'high', documentNumber: 'TN-890', referenceIds: [], filename: 'invoice-889.pdf', at: new Date() } } });
        const dupPanel = (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.procurement)).body.INVOICE.find((d: any) => d.id === String(emailedInvoice._id)).check;
        check('review panel: the same vendor and invoice number emailed twice is flagged as a duplicate', dupPanel.flags.some((f: string) => /^Flag: Duplicate invoice number \(also emailed/.test(f)), dupPanel);
        await EmailMessage.updateOne({ _id: (await saved(vagueInvoice))!._id }, { $unset: { document: '', ocr: '' } });
        await setOcr({ documentType: 'INVOICE', documentNumber: 'TN-890', documentDate: '2026-12-20', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal, vendorName: 'TechNova Systems Pvt Ltd' });

        // Only the PO's buyer has the action; the vendor sees a neutral status
        const buyerCard = (await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t.procurement)).body;
        check('review: the PO\u2019s buyer is asked to "Review emailed invoice"', buyerCard.yourAction === true && buyerCard.actionLabel === 'Review emailed invoice', { yourAction: buyerCard.yourAction, label: buyerCard.actionLabel });
        check('review: Finance has no action on it', (await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t.finance)).body.yourAction !== true);
        const { trackForRequisition } = await import('../src/services/journey.service');
        const vendorTrack = async () => trackForRequisition((await PurchaseRequisition.findById(docFlow.pr._id))!, { ...v1Me, id: v1Me._id, vendor: vendor1 });
        const vendorWaits = (await vendorTrack()).steps.find((st) => st.label === 'Invoice');
        check('review: the vendor sees "Invoice sent via email · awaiting review", with no action and no checks', vendorWaits?.status === 'Invoice sent via email · awaiting review' && !vendorWaits.invoiceEmailNote && !vendorWaits.invoiceAwaiting && !(await vendorTrack()).yourAction, vendorWaits);
        check('summary line: the vendor is told the team only, not the buyer\u2019s name', (await vendorTrack()).message === 'Emailed invoice awaiting review at Procurement', (await vendorTrack()).message);
        // Phase 98: the vendor's whole name must match, not its first word
        const { checkInvoiceEmail: checkRead } = await import('../src/services/emailGuide.service');
        const readAs = (vendorName: string) => checkRead({ documentType: 'INVOICE', referenceIds: ['PO-9'], grandTotal: 100, vendorName }, { poNumber: 'PO-9', billable: 100, vendorName: 'TechNova Systems Pvt Ltd' }, new Date()).state;
        check('vendor match: the same name, written another way, still matches', readAs('TECHNOVA SYSTEMS PRIVATE LIMITED') === 'verified' && readAs('M/s. TechNova Systems Pvt. Ltd.') === 'verified', [readAs('TECHNOVA SYSTEMS PRIVATE LIMITED'), readAs('M/s. TechNova Systems Pvt. Ltd.')]);
        check('vendor match: a similarly named vendor does not pass', readAs('TechNova Labs Pvt Ltd') === 'mismatch' && readAs('TechNova Systems Global Pvt Ltd') === 'mismatch' && readAs('TechNova') === 'mismatch', [readAs('TechNova Labs Pvt Ltd'), readAs('TechNova Systems Global Pvt Ltd'), readAs('TechNova')]);
        const otherBuyer = await User.create({ name: 'Other Buyer', email: 'procurement5@p2p.local', password: PASSWORD, role: 'PROCUREMENT', doaLimit: 100_000 });
        t.procurement5 = await login('procurement5');
        check('review: another buyer cannot review it', (await call('POST', `/mail/${emailedInvoice._id}/invoice-review`, t.procurement5, { decision: 'REJECT', reason: 'Not mine' })).status === 403);
        await User.deleteOne({ _id: otherBuyer._id });
        check('review: Finance cannot review it', (await call('POST', `/mail/${emailedInvoice._id}/invoice-review`, t.finance, { decision: 'REJECT', reason: 'No' })).status === 403);
        check('review: rejecting needs a reason', (await call('POST', `/mail/${emailedInvoice._id}/invoice-review`, t.procurement, { decision: 'REJECT', reason: '' })).status >= 400);

        // Reject: the vendor is emailed why, and the step goes back to them
        const rejectedNow = await call('POST', `/mail/${emailedInvoice._id}/invoice-review`, t.procurement, { decision: 'REJECT', reason: 'Wrong GSTIN on the invoice' });
        await settled();
        const rejectMail = await EmailMessage.findOne({ event: 'invoice.rejected', dedupeKey: `invoice.rejected:email:${emailedInvoice._id}` });
        check('review: a rejection emails the vendor the reason', rejectedNow.status === 200 && !!rejectMail && rejectMail.to.some((r) => r.email === vendor1Email.toLowerCase()) && rejectMail.bodyText.includes('Wrong GSTIN on the invoice'), rejectMail?.to);
        const backToVendor = (await vendorTrack());
        check('review: the step goes back to waiting on the vendor, with the reason', backToVendor.steps.find((st) => st.label === 'Invoice')?.invoiceEmailNote === 'Emailed invoice rejected: Wrong GSTIN on the invoice' && backToVendor.yourAction === true, backToVendor.steps.find((st) => st.label === 'Invoice'));
        check('review: a reviewed invoice cannot be reviewed again', (await call('POST', `/mail/${emailedInvoice._id}/invoice-review`, t.procurement, { decision: 'REJECT', reason: 'Again' })).status === 409);

        // The vendor emails it again; this time it is accepted, which creates the portal invoice. Its GRN is large, so the invoice goes as a link.
        await EmailMessage.updateOne({ _id: (await saved(grnDoc))!._id }, { $set: { 'attachments.0.size': 15 * 1024 * 1024 - 6000 } });
        const secondInvoice = deliver({ from: `TechNova <${vendor1Email}>`, cc: 'office@hospital.test', subject: `Invoice ${docFlow.po.poNumber}`, body: 'Corrected invoice attached.', verified: true, attachments: pdf('inv-891.pdf') });
        await sync();
        const second = (await saved(secondInvoice))!;
        await setOcrOn(second._id, { documentType: 'INVOICE', documentNumber: 'TN-891', referenceIds: [docFlow.po.poNumber], grandTotal: poTotal, vendorName: 'TechNova Systems Pvt Ltd' });
        check('review: the corrected invoice is filed and waits for review again', second.document?.type === 'INVOICE' && (await invoiceStepNow('procurement'))?.status === 'Invoice received via email · awaiting review');
        const lines = (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.procurement)).body.lines;
        const accept = { decision: 'ACCEPT', invoiceNumber: 'TN-891', invoiceDate: new Date().toISOString(), claimedTotal: poTotal, items: lines.map((l: any) => ({ poItemId: l.id, quantity: l.open, unitPrice: l.unitPrice, taxRate: l.taxRate })) };
        const accepted = await call('POST', `/mail/${second._id}/invoice-review`, t.procurement, accept);
        check('review: accepting creates the portal invoice from the reviewed fields, linked to the email', accepted.status === 201 && accepted.body.invoice?.invoiceNumber === 'TN-891' && String(accepted.body.invoice.sourceEmail) === String(second._id), accepted.body);
        check('review: accepting twice does not create a second invoice', (await call('POST', `/mail/${second._id}/invoice-review`, t.procurement, accept)).status === 409 && (await Invoice.countDocuments({ purchaseOrder: docFlow.po._id })) === 1);
        const reviewedStep = await invoiceStepNow();
        check('review: the Invoice step is done, "Reviewed via platform"', reviewedStep?.state === 'done' && reviewedStep.reviewed?.via === 'platform' && !!reviewedStep.reviewed.at, reviewedStep);
        const staffCard = (await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t.requester)).body;
        const nowStep = staffCard.steps.find((st: any) => st.state === 'current');
        // Phase 110: this PO's GRN came in by email, so the step says so until the quantities are recorded
        check('review: the card moves on to Goods receipt, saying the emailed GRN is in and quantities are to be recorded', nowStep?.label === 'Goods receipt & inspection' && nowStep?.state === 'current' && nowStep?.status === 'GRN received by email; quantities to be recorded', staffCard.steps.map((st: any) => [st.label, st.state, st.status]));
        check('review: Submit Invoice stays on the vendor\u2019s PO row', (await rowNow())?.canInvoice !== undefined);

        // Phase 118: the emailed GRN is a raw file: Finance is neither flagged nor emailed until the Store posts the GRN
        await sleep(300);
        check('documents: with only an emailed GRN, the PO is not ready for Finance and Finance is not emailed', !(await PurchaseOrder.findById(docFlow.po._id))?.documentReview?.readyAt && !(await EmailMessage.exists({ event: { $in: ['po.documents', 'invoice.received'] }, 'links.purchaseOrder': docFlow.po._id })));
        const docGrn = await call('POST', '/grn', t.store, grnFor(docFlow.po, { receivedQty: docFlow.po.items[0].quantity, acceptedQty: docFlow.po.items[0].quantity }));
        check('documents: the Store posts the GRN in the portal', docGrn.status === 201, docGrn.body);
        // PO + GRN + invoice are in: Finance is flagged and emailed once, with the files, portal-only
        let flaggedNow = false;
        for (let i = 0; i < 30 && !flaggedNow; i++) { await sleep(100); flaggedNow = !!(await PurchaseOrder.findById(docFlow.po._id))?.documentReview?.readyAt; }
        check('documents: with PO, GRN and the accepted invoice in, the PO is flagged for Finance', flaggedNow);
        await settled();
        const docsMail = await EmailMessage.find({ event: 'po.documents', 'links.purchaseOrder': docFlow.po._id });
        const attached = (docsMail[0]?.outAttachments ?? []).map((a) => a.name);
        check('documents: Finance is emailed once, from the mailbox, to the Finance users on record', docsMail.length === 1 && docsMail[0].to.map((r) => r.email).join() === (await User.find({ role: 'FINANCE', isActive: true })).map((u) => u.email).join() && docsMail[0].from.email === 'office@hospital.test', docsMail.map((m) => m.to));
        check('documents: the PO and GRN are attached', attached.includes('PO_4471.pdf') && attached.includes('GRN-889.pdf'), attached);
        check('documents: over 15 MB, the invoice goes as an in-app download link', !attached.includes('inv-891.pdf') && /Too large to attach: inv-891\.pdf\. Download it in Pulse Save/.test(docsMail[0]?.bodyText ?? ''), docsMail[0]?.bodyText);
        check('documents: it is portal-only, with a Review in Portal link', /cannot be done by replying to this email/.test(docsMail[0]?.bodyText ?? '') && /Review in Portal/.test(docsMail[0]?.bodyHtml ?? ''));
        check('documents: it names the invoice and what OCR read', /Invoice: TN-891/.test(docsMail[0]?.bodyText ?? '') && /Read from the emailed invoice: TN-891/.test(docsMail[0]?.bodyText ?? ''), docsMail[0]?.bodyText);
        const queue = (await call('GET', '/mail/documents/review', t.finance)).body;
        check('documents: the PO is on Finance\u2019s list to verify', queue.waiting.some((r: { id: string }) => r.id === String(docFlow.po._id)));
        check('documents: only Finance verifies', (await call('POST', `/mail/documents/${docFlow.po._id}/verify`, t.procurement, {})).status === 403);
        const verified = await call('POST', `/mail/documents/${docFlow.po._id}/verify`, t.finance, { remarks: 'PO, GRN and invoice agree' });
        check('documents: Finance marks them verified', verified.status === 200 && !!(await PurchaseOrder.findById(docFlow.po._id))?.documentReview?.verifiedAt && !(await call('GET', '/mail/documents/review', t.finance)).body.waiting.some((r: { id: string }) => r.id === String(docFlow.po._id)));

        // Medium-agnostic: a PO whose GRN and invoice were both entered in the portal also reaches Finance
        const portalFlow = await acceptedPo('Portal only gloves', 'GOODS', 1, 25);
        const portalPo = (await PurchaseOrder.findById(portalFlow.po._id))!;
        const portalInvoiced = await call('POST', '/invoices', t.vendor1, { purchaseOrderId: portalFlow.po._id, invoiceNumber: 'PORTAL-1', invoiceDate: new Date().toISOString(), claimedTotal: portalPo.grandTotal, items: [{ poItemId: portalPo.items[0]._id, quantity: 1, unitPrice: portalPo.items[0].unitPrice, taxRate: portalPo.items[0].taxRate }] });
        check('documents: an invoice alone is not enough', !(await PurchaseOrder.findById(portalFlow.po._id))?.documentReview?.readyAt);
        // Phase 103: with the invoice in, the Store is asked once for the GRN, in the PO's internal thread
        const sentHeader = (r: Res) => JSON.parse(decodeURIComponent(r.headers.get('x-sent-emails') ?? '%5B%5D')) as { from: string; to: string[] }[];
        const grnAsk = await EmailMessage.findOne({ event: 'grn.request', 'links.purchaseOrder': portalFlow.po._id });
        check('grn request: the Store is emailed once the invoice is in, in the PO\u2019s thread', !!grnAsk && grnAsk.to.some((a) => a.email === 'store@p2p.local') && grnAsk.threadKey === `po:${portalFlow.po._id}:internal` && grnAsk.audience === 'INTERNAL', grnAsk && { to: grnAsk.to, thread: grnAsk.threadKey });
        check('grn request: the subject keeps the PO code and asks for the GRN, under 90 characters', /^PO-\d{4}-\d{5}: .+ — Goods received\? Send GRN \| Pulse Save$/.test(grnAsk?.subject ?? '') && (grnAsk?.subject.length ?? 99) <= 90, grnAsk?.subject);
        check('grn request: the body says why (item and amount), the action (the mailbox in CC) and what happens next', /Why: .+\((?:₹|INR).+\) are ready for goods receipt and inspection\.\nAction needed: .+CC: the Pulse Save mailbox \(office@hospital\.test\).+\nWhat happens next: Once the GRN is received, it moves to Finance/.test(grnAsk?.bodyText ?? ''), grnAsk?.bodyText);
        check('sent toast: the vendor\u2019s response says the hospital team was emailed, with no staff address', portalInvoiced.status === 201 && sentHeader(portalInvoiced).length > 0 && sentHeader(portalInvoiced).every((e) => e.from === 'office@hospital.test' && e.to.join() === 'the hospital team'), sentHeader(portalInvoiced));
        // Phase 105: the buyer (or Admin) can remind the Store while the GRN is still to come
        const grnStepFor = async (who: string) => (await call('GET', `/requisitions/${portalFlow.pr._id}/journey`, t[who])).body?.steps?.find((st: any) => st.label === 'Goods receipt & inspection');
        check('follow up Store: offered to the PO\u2019s buyer and Admin while the GRN is pending, not to others', !!(await grnStepFor('procurement'))?.storeFollowUp && !!(await grnStepFor('admin'))?.storeFollowUp && !(await grnStepFor('finance'))?.storeFollowUp && !(await grnStepFor('store'))?.storeFollowUp, await grnStepFor('procurement'));
        const strangerBuyer = await User.create({ name: 'Stranger Buyer', email: 'procurement6@p2p.local', password: PASSWORD, role: 'PROCUREMENT', doaLimit: 100_000 });
        const strangerTry = await call('POST', `/purchase-orders/${portalFlow.po._id}/follow-up-store`, await login('procurement6'));
        await User.deleteOne({ _id: strangerBuyer._id });
        check('follow up Store: another buyer may not send it', strangerTry.status === 403, strangerTry.status);
        const storeNudge = await call('POST', `/purchase-orders/${portalFlow.po._id}/follow-up-store`, t.procurement);
        const storeReminder = await EmailMessage.findOne({ event: 'grn.request', 'links.purchaseOrder': portalFlow.po._id, subject: /^Reminder: / });
        check('follow up Store: the reminder goes to the Store in the PO\u2019s thread, with the "Email sent" details', storeNudge.status === 200 && !!storeReminder && storeReminder.to.some((a) => a.email === 'store@p2p.local') && storeReminder.threadKey === `po:${portalFlow.po._id}:internal` && sentHeader(storeNudge).some((e) => e.to.includes('store@p2p.local')), { status: storeNudge.status, body: storeNudge.body });
        check('follow up Store: subject "Reminder: PO-…: … — Goods received? Send GRN | Pulse Save", under 90 characters, three lines', /^Reminder: PO-\d{4}-\d{5}: .+ — Goods received\? Send GRN \| Pulse Save$/.test(storeReminder?.subject ?? '') && (storeReminder?.subject.length ?? 99) <= 90 && /Why: This is a reminder\. .+\nAction needed: Once the goods arrive, send the GRN\. To: Procurement buyer \(.+\) · CC: the Pulse Save mailbox \(.+\)\. Reply directly to this email with the GRN attached, or send a new email with the subject "GRN - PO-\d{4}-\d{5}"\. You can also record it directly in Pulse Save\.\nWhat happens next: .+/.test(storeReminder?.bodyText ?? ''), storeReminder?.subject);
        // Phase 109: once sent, it stays disabled for an hour (server-side, from the time on record)
        const storeAgain = await call('POST', `/purchase-orders/${portalFlow.po._id}/follow-up-store`, t.admin);
        const cooled = await grnStepFor('procurement');
        check('follow up Store: a second one within the hour gets 429 "Follow-up already sent. Try again in X min."', storeAgain.status === 429 && /^Follow-up already sent\. Try again in (59|60) min\.$/.test(storeAgain.body.message ?? '') && (await EmailMessage.countDocuments({ event: 'grn.request', 'links.purchaseOrder': portalFlow.po._id, subject: /^Reminder: / })) === 1, storeAgain.body);
        check('follow up Store: the response and the journey carry the last-sent and next-allowed times', !!storeNudge.body.lastAt && new Date(storeNudge.body.nextAt).getTime() - new Date(storeNudge.body.lastAt).getTime() === 3_600_000 && !!cooled?.storeFollowUp?.nextAt && new Date(cooled.storeFollowUp.nextAt).getTime() > Date.now(), { body: storeNudge.body, step: cooled?.storeFollowUp });
        await PurchaseOrder.updateOne({ _id: portalFlow.po._id }, { $set: { storeFollowUpAt: new Date(Date.now() - 61 * 60_000) } });
        // Phase 108: the GRN request names who to send it to, and says a reply with the GRN works; such replies are filed
        const buyerAddress = (await User.findById(portalPo.createdBy))!.email;
        const financeAddr = (await User.findOne({ role: 'FINANCE' }))!.email;
        check('grn request: To the buyer and Finance by role and address, the mailbox in CC, reply or the suggested subject', (grnAsk?.bodyText ?? '').includes(`To: Procurement buyer (${buyerAddress}) and Finance (${financeAddr}) · CC: the Pulse Save mailbox (office@hospital.test). Reply directly to this email with the GRN attached, or send a new email with the subject "GRN - ${portalPo.poNumber}".`), grnAsk?.bodyText);
        check('grn request: the footer does not say replies change nothing', (grnAsk?.bodyText ?? '').includes('Reply to this email with the GRN attached to send it in') && !(grnAsk?.bodyText ?? '').includes("replies don't change"), grnAsk?.bodyText.slice(-300));
        const { subjectLine } = await import('../src/services/notify.service');
        const replyFlow = await acceptedPo('Reply GRN masks', 'GOODS', 1, 20);
        const grnReply = deliver({ from: 'Store <store@p2p.local>', subject: `Re: ${subjectLine(replyFlow.po.poNumber, 'Reply GRN masks RFQ', 'Goods received? Send GRN', 'Reminder: ')}`, body: 'GRN attached.', verified: true, attachments: [{ filename: 'scan.pdf', mimeType: 'application/pdf', size: 3000 }] });
        const invReply = deliver({ from: `Vendor <${vendor1Email}>`, subject: `Re: ${subjectLine(replyFlow.po.poNumber, 'Reply GRN masks RFQ', 'Invoice rejected, resubmit')}`, body: 'Corrected invoice attached.', verified: true, attachments: [{ filename: 'corrected.pdf', mimeType: 'application/pdf', size: 3000 }] });
        await sync();
        const grnFiled = await saved(grnReply);
        const invFiled = await saved(invReply);
        check('reply: the Store\u2019s reply with the GRN attached is filed as the PO\u2019s GRN', grnFiled?.document?.type === 'GRN' && String(grnFiled.document.purchaseOrder) === String(replyFlow.po._id), grnFiled?.document);
        check('reply: the vendor\u2019s reply with the corrected invoice is filed as the PO\u2019s emailed invoice', invFiled?.document?.type === 'INVOICE' && String(invFiled.document.purchaseOrder) === String(replyFlow.po._id), invFiled?.document);
        const replyThread = (await call('GET', `/mail/record?po=${replyFlow.po._id}`, t.procurement)).body as any[];
        check('reply: both show in the PO\u2019s Email Thread view', (replyThread ?? []).filter((m: any) => [grnFiled?.id, invFiled?.id].includes(m.id)).length === 2, (replyThread ?? []).map((m: any) => m.subject));
        // Phase 110: a subject that is only the PO number, from the Store, with an attachment named GRN, is filed as its GRN
        const emailedGrnFlow = await acceptedPo('Bare number GRN', 'GOODS', 1, 20);
        const emailedGrnMail = deliver({ from: 'Store <store@p2p.local>', subject: emailedGrnFlow.po.poNumber, body: 'Attached.', verified: true, attachments: [{ filename: 'Pulse GRN.png', mimeType: 'image/png', size: 3000 }] });
        await sync();
        const emailedGrnFiled = await saved(emailedGrnMail);
        check('bare PO number subject: the Store’s "Pulse GRN.png" is filed as that PO’s GRN (the number does not name a PO document)', emailedGrnFiled?.document?.type === 'GRN' && String(emailedGrnFiled.document.purchaseOrder) === String(emailedGrnFlow.po._id), emailedGrnFiled?.document);
        const { decideDocument } = await import('../src/services/mailWorkflow.service');
        const ocrConflict = await decideDocument(emailedGrnFiled!, { type: 'GRN', texts: [portalPo.poNumber] });
        check('bare PO number subject: a different PO number read by OCR does not override or conflict with the subject’s', String(ocrConflict?.purchaseOrder) === String(emailedGrnFlow.po._id) && ocrConflict?.type === 'GRN', ocrConflict);
        // Phase 112: the emailed GRN is offered to the Store to record its quantities; a portal GRN then takes over
        const poRow = async (who: string, id: string) => ((await call('GET', '/purchase-orders', t[who])).body as any[]).find((p: any) => p._id === String(id));
        const withEmailGrn = await poRow('store', emailedGrnFlow.po._id);
        check('confirm GRN from email: the PO list flags the emailed GRN, with its file, for the Store', withEmailGrn?.grnEmail?.emailId === String(emailedGrnFiled!._id) && withEmailGrn?.grnEmail?.filename === 'Pulse GRN.png' && !!withEmailGrn?.grnEmail?.attachmentId, withEmailGrn?.grnEmail);
        const confirmed = await call('POST', '/grn', t.store, grnFor(emailedGrnFlow.po, { receivedQty: 1, acceptedQty: 1 }));
        const afterConfirm = await poRow('store', emailedGrnFlow.po._id);
        const goodsStep = (await call('GET', `/requisitions/${emailedGrnFlow.pr._id}/journey`, t.procurement)).body?.steps?.find((st: any) => st.label === 'Goods receipt & inspection');
        check('confirm GRN from email: saving records a normal portal GRN; the flag goes and the goods receipt step is done', confirmed.status === 201 && !afterConfirm?.grnEmail && goodsStep?.state === 'done', { status: confirmed.status, step: goodsStep });
        // Phase 117: the PO's PDF can be previewed before it is emailed, with the PO's own access
        const poPdf = await raw(`/purchase-orders/${emailedGrnFlow.po._id}/pdf`, t.store);
        check('preview: the PO PDF opens for staff before sending, as a PDF', poPdf.status === 200 && poPdf.bytes.subarray(0, 4).toString() === '%PDF', poPdf.status);
        // Phase 112: an emailed invoice under review is not offered again as a portal invoice
        const underReview = await poRow('vendor1', replyFlow.po._id);
        check('vendor: no Submit Invoice while the emailed invoice is under review', underReview?.invoiceEmail?.awaiting === true && underReview?.canInvoice === false && !underReview?.grnEmail, { canInvoice: underReview?.canInvoice, invoiceEmail: underReview?.invoiceEmail });
        // Phase 113: an emailed GRN is read once when filed (as a GRN of its PO), its quantities kept for the Store
        {
          const { setOcrClient, schemaFor, contextText } = await import('../src/services/ocr.service');
          const { resetOcrRateLimit } = await import('../src/services/mailWorkflow.service');
          const { nearNumber, documentCheck } = await import('../src/services/emailGuide.service');
          const grnSchema = schemaFor('GRN') as any;
          const anySchema = schemaFor() as any;
          check('ocr schema: a GRN’s lines require only name and quantity; other documents keep rate, tax and amount', JSON.stringify(grnSchema.properties.lineItems.items.required) === '["name","quantity"]' && anySchema.properties.lineItems.items.required.includes('rate'), grnSchema.properties.lineItems.items.required);
          const prompt = contextText({ expectedType: 'GRN', poNumber: 'PO-2026-00001', items: ['Gloves'] });
          check('ocr prompt: names the expected PO and items, and says to report what is printed', prompt.includes('Expected purchase order: PO-2026-00001.') && prompt.includes('Expected items: Gloves.') && prompt.includes('Report only what is actually printed'), prompt);
          const misread = documentCheck('GRN', { documentType: 'GRN', referenceIds: ['PO-2026-00012'] }, { poNumber: 'PO-2026-00001', poTotal: 0, billable: 0, grnNumbers: [] });
          check('ocr cross-check: a number one or two characters off is a possible misread, not a PO mismatch', nearNumber('PO-2026-00012', 'PO-2026-00001') && !nearNumber('PO-2026-00345', 'PO-2026-00001') && !misread.flags.some((f) => /mismatch/.test(f)) && misread.notes.some((n) => n === 'Possible misread: reads PO-2026-00012, expected PO-2026-00001'), misread);
          const otherVendorPo = await PurchaseOrder.findOne({ vendor: { $ne: vendor1 } }).select('poNumber');
          const vendorMail = deliver({ from: `Vendor <${vendor1Email}>`, subject: 'Invoice attached', body: 'Please find attached.', verified: true, attachments: [{ filename: 'invoice.pdf', mimeType: 'application/pdf', size: 3000 }] });
          await sync();
          const vendorMsg = (await saved(vendorMail))!;
          const crossed = otherVendorPo ? await decideDocument(vendorMsg, { type: 'INVOICE', texts: [otherVendorPo.poNumber, 'PO-2026-99999'] }) : null;
          check('ocr cross-check: a number OCR read on another vendor’s PO, or one that does not exist, is ignored', !!otherVendorPo && String(crossed?.purchaseOrder ?? '') !== String(otherVendorPo._id), { crossed, other: otherVendorPo?.poNumber });
          let calls = 0;
          let seen: any;
          const storedFlow = await acceptedPo('Stored qty gloves', 'GOODS', 5, 20);
          setOcrClient({ isConfigured: () => true, read: async (_d: Buffer, _m: string, _t: number, ctx?: any) => { if (ctx?.poNumber === storedFlow.po.poNumber) { calls += 1; seen = ctx; } return { documentType: { value: 'GRN', confidence: 'high' }, referenceIds: [{ value: storedFlow.po.poNumber, confidence: 'high' }], lineItems: [{ name: { value: 'Stored qty gloves', confidence: 'high' }, quantity: { value: '3', confidence: 'high' } }], boxes: { value: '4', confidence: 'high' } }; } });
          resetOcrRateLimit();
          const storedMail = deliver({ from: 'Store <store@p2p.local>', subject: storedFlow.po.poNumber, body: 'Attached.', verified: true, attachments: [{ filename: 'GRN scan.png', mimeType: 'image/png', size: 3000 }] });
          await sync();
          setOcrClient({ isConfigured: () => false, read: async () => ({}) });
          resetOcrRateLimit();
          const storedMsg = await saved(storedMail);
          check('emailed GRN: read once on filing, as a GRN of its PO, and its line quantities kept', storedMsg?.document?.type === 'GRN' && calls === 1 && seen?.expectedType === 'GRN' && seen?.poNumber === storedFlow.po.poNumber && storedMsg?.ocr?.lines?.[0]?.quantity === 3 && storedMsg.ocr.lines[0].name === 'Stored qty gloves', { calls, seen, lines: storedMsg?.ocr?.lines });
          const storedRow = ((await call('GET', '/purchase-orders', t.store)).body as any[]).find((p: any) => p._id === String(storedFlow.po._id));
          check('emailed GRN: the PO list hands the Store those quantities, so the form fills without reading the file again', storedRow?.grnEmail?.lines?.[0]?.quantity === 3, storedRow?.grnEmail);
          // Phase 115: the boxes printed on it are read and kept too, for the form's box fields; a fraction is not trusted
          const { sanitiseOcr } = await import('../src/services/ocr.service');
          check('ocr boxes: the boxes printed on the emailed GRN are kept and handed to the form; a non-whole count is dropped', storedMsg?.ocr?.boxes === 4 && storedRow?.grnEmail?.boxes === 4 && sanitiseOcr({ boxes: { value: '2.5', confidence: 'high' } }).boxes.value === null, { boxes: storedMsg?.ocr?.boxes, row: storedRow?.grnEmail?.boxes });
          // Phase 115: "Email instead?" is not offered once the GRN is filed from a verified email
          const guideFiled = await call('GET', `/purchase-orders/${storedFlow.po._id}/email-guide?kind=grn`, t.store);
          const guideFresh = await call('GET', `/purchase-orders/${storedFlow.po._id}/email-guide?kind=invoice`, t.vendor1);
          check('email instead: the guide says the GRN is already filed from email (banner hidden), not the invoice', guideFiled.body?.filed === true && guideFresh.body?.filed === false, { grn: guideFiled.body?.filed, invoice: guideFresh.body?.filed, status: guideFresh.status });
          // Partial delivery: after a portal GRN for part of it, a newer emailed GRN for the rest is offered again; the old one is not
          const partGrn = await call('POST', '/grn', t.store, grnFor(storedFlow.po, { receivedQty: 3, acceptedQty: 3, shortageReason: 'Balance to follow' }));
          check('partial delivery: the first 3 of 5 are recorded in the portal', partGrn.status === 201, partGrn.body);
          const afterPart = ((await call('GET', '/purchase-orders', t.store)).body as any[]).find((p: any) => p._id === String(storedFlow.po._id));
          const restMail = deliver({ from: 'Store <store@p2p.local>', subject: storedFlow.po.poNumber, body: 'Rest attached.', verified: true, attachments: [{ filename: 'GRN rest.png', mimeType: 'image/png', size: 3000 }] });
          await sync();
          const restRow = ((await call('GET', '/purchase-orders', t.store)).body as any[]).find((p: any) => p._id === String(storedFlow.po._id));
          check('partial delivery: the recorded emailed GRN is not offered again, the later one for the rest is', !afterPart?.grnEmail && restRow?.grnEmail?.emailId === String((await saved(restMail))!._id), { after: afterPart?.grnEmail, rest: restRow?.grnEmail });
        }
        // Phase 119: with a portal GRN but the emailed invoice not yet accepted by its buyer, Finance waits
        const replyGrn = await call('POST', '/grn', t.store, grnFor(replyFlow.po, { receivedQty: 1, acceptedQty: 1 }));
        await sleep(300);
        check('finance gate: a portal GRN and an emailed invoice still under review are not ready for Finance, and Finance is not emailed', replyGrn.status === 201 && !(await PurchaseOrder.findById(replyFlow.po._id))?.documentReview?.readyAt && !(await EmailMessage.exists({ event: { $in: ['po.documents', 'invoice.received'] }, 'links.purchaseOrder': replyFlow.po._id })), replyGrn.status);
        // Already read, so the OCR backfill checks further on are not handed this test invoice
        await EmailMessage.updateOne({ _id: invFiled!._id }, { $set: { ocr: { documentType: 'INVOICE', confidence: 'low', referenceIds: [], filename: 'corrected.pdf', at: new Date() }, ocrAt: new Date() } });
        // Phase 104: Finance is not emailed the invoice while the GRN is missing; the invoice's saved file goes with the documents email
        check('finance gate: no "Invoice to verify" email before the GRN', !(await EmailMessage.exists({ event: 'invoice.received', 'links.purchaseOrder': portalFlow.po._id })));
        await Invoice.updateOne({ purchaseOrder: portalFlow.po._id }, { $push: { files: { driveFileId: 'saved-invoice-file', name: 'PORTAL-1.pdf', mimeType: 'application/pdf', size: 2048 } } });
        // Phase 112: View Invoice opens the vendor's original file; the Store may download it
        const storeInvoice = ((await call('GET', '/purchase-orders', t.store)).body as any[]).find((p: any) => p._id === String(portalFlow.po._id))?.invoices?.[0];
        const original = storeInvoice?.files?.[0];
        const originalDownload = original ? await call('GET', `/invoices/${storeInvoice._id}/files/${original._id}`, t.store) : null;
        check('view invoice: the Store’s PO list carries the invoice’s original file, and the Store is let through to open it (this test file has no bytes in the test Drive)', original?.name === 'PORTAL-1.pdf' && !('driveFileId' in original) && !!originalDownload && ![401, 403, 404].includes(originalDownload.status), { original, status: originalDownload?.status });
        const portalGrn = await call('POST', '/grn', t.store, grnFor(portalFlow.po, { receivedQty: 1, acceptedQty: 1 }));
        const financeAddress = (await User.findOne({ role: 'FINANCE' }))!.email;
        check('sent toast: the Store\u2019s GRN response names who was emailed (Finance\u2019s documents email), from the mailbox', sentHeader(portalGrn).some((e) => e.from === 'office@hospital.test' && e.to.includes(financeAddress)), sentHeader(portalGrn));
        check('follow up Store: gone once the GRN is in', !(await grnStepFor('procurement'))?.storeFollowUp && (await call('POST', `/purchase-orders/${portalFlow.po._id}/follow-up-store`, t.procurement)).status === 422);
        check('grn request: sent only once per PO', (await EmailMessage.countDocuments({ event: 'grn.request', 'links.purchaseOrder': portalFlow.po._id, subject: { $not: /^Reminder: / } })) === 1);
        let portalFlagged = false;
        for (let i = 0; i < 30 && !portalFlagged; i++) { await sleep(100); portalFlagged = !!(await PurchaseOrder.findById(portalFlow.po._id))?.documentReview?.readyAt; }
        await settled();
        const portalMail = await EmailMessage.findOne({ event: 'po.documents', 'links.purchaseOrder': portalFlow.po._id });
        check('documents: with the GRN and invoice entered in the portal, Finance is flagged and emailed, the PO attached as a PDF', portalFlagged && !!portalMail && portalMail.outAttachments.some((a) => /\.pdf$/.test(a.name)), portalMail?.outAttachments);
        check('finance gate: once all three are in, Finance gets one email, not the invoice email too', (await EmailMessage.countDocuments({ event: 'po.documents', 'links.purchaseOrder': portalFlow.po._id })) === 1 && !(await EmailMessage.exists({ event: 'invoice.received', 'links.purchaseOrder': portalFlow.po._id })));
        check('finance gate: the invoice\u2019s saved file is attached, with the PO', !!portalMail?.outAttachments.some((a) => a.key === 'drive:saved-invoice-file' && a.name === 'PORTAL-1.pdf') && portalMail.outAttachments.some((a) => a.key.startsWith('pdf:po:')), portalMail?.outAttachments.map((a) => a.key));
        // Phase 113: the attachments are for reference; the work is done in the portal, with a direct link to the PO
        check('finance email: attachments for reference only, verification in the portal, a "Review in Portal" link to the PO', (portalMail?.bodyText ?? '').includes('The attached documents are for reference only.') && (portalMail?.bodyText ?? '').includes('3-way match and payment release in the Pulse Save portal') && (portalMail?.bodyText ?? '').includes(`Review in Portal: `) && (portalMail?.bodyText ?? '').includes(`/purchase-orders?focus=${portalFlow.po._id}`), portalMail?.bodyText);
        const portalCard = (await call('GET', `/requisitions/${portalFlow.pr._id}/journey`, t.procurement)).body;
        check('documents badge: a portal GRN and invoice (nothing emailed) count, with the PO itself: 3/3', portalCard.documents?.po === 1 && portalCard.documents.grn >= 1 && portalCard.documents.invoice >= 1, portalCard.documents);
        const { GoodsReceipt } = await import('../src/models/GoodsReceipt');
        await GoodsReceipt.updateOne({ purchaseOrder: portalFlow.po._id }, { $push: { files: { driveFileId: 'signed-grn-file', name: 'signed-grn.pdf', mimeType: 'application/pdf', size: 1024 } } });
        const portalDocs = (await call('GET', `/mail/documents?po=${portalFlow.po._id}`, t.finance)).body;
        check('documents modal: lists the portal GRN’s attached files, for /grn/:id/files/:fileId', portalDocs?.portal?.grnFiles?.[0]?.files?.[0]?.name === 'signed-grn.pdf' && !!portalDocs.portal.grnFiles[0].grnId && !('driveFileId' in portalDocs.portal.grnFiles[0].files[0]), portalDocs?.portal?.grnFiles);
        check('finance gate: the subject and the three lines', /^PO-\d{4}-\d{5}: .+ — Ready for 3-way match \(Finance\) \| Pulse Save$/.test(portalMail?.subject ?? '') && /Why: .+\nAction needed: .+\nWhat happens next: .+/.test(portalMail?.bodyText ?? ''), portalMail?.subject);
        const otherRow = ((await call('GET', '/purchase-orders', t.vendor1)).body as any[]).find((p) => p._id === String(flow.po._id));
        check('invoice by email: a PO with no emailed invoice shows nothing', !!otherRow && !otherRow.invoiceEmailAt, otherRow?.invoiceEmailAt);

        // Phase 90: "Email instead?" — the real addresses, the mailbox in CC, and a subject the rules recognise
        const financeEmail = (await User.findOne({ role: 'FINANCE' }))!.email;
        const invoiceGuide = await call('GET', `/purchase-orders/${docFlow.po._id}/email-guide?kind=invoice`, t.vendor1);
        check('email guide: the vendor sends the final invoice to Finance, the mailbox in CC', invoiceGuide.status === 200 && invoiceGuide.body.to.includes(financeEmail) && invoiceGuide.body.cc === 'office@hospital.test' && invoiceGuide.body.subject === `Invoice - ${docFlow.po.poNumber}` && invoiceGuide.body.toLabels.includes(`Finance (${financeEmail})`), invoiceGuide.body);
        const grnGuide = (await call('GET', `/purchase-orders/${docFlow.po._id}/email-guide?kind=grn`, t.store)).body;
        check('email guide: the Store sends the GRN to the buyer and Finance', grnGuide.to.includes('procurement@p2p.local') && grnGuide.to.includes(financeEmail) && grnGuide.subject === `GRN - ${docFlow.po.poNumber}` && grnGuide.toLabels.includes('Procurement buyer (procurement@p2p.local)'), grnGuide);
        const poGuide = (await call('GET', `/purchase-orders/${docFlow.po._id}/email-guide?kind=po`, t.procurement)).body;
        check('email guide: Procurement sends the PO to the vendor', poGuide.to.join() === vendor1Email.toLowerCase() && poGuide.subject === `Purchase Order ${docFlow.po.poNumber}`, poGuide);
        check('email guide: only the role that sends it gets it', (await call('GET', `/purchase-orders/${docFlow.po._id}/email-guide?kind=po`, t.vendor1)).status === 403 && (await call('GET', `/purchase-orders/${docFlow.po._id}/email-guide?kind=grn`, t.requester)).status === 403);
        check('email guide: another vendor cannot read it for this PO', (await call('GET', `/purchase-orders/${docFlow.po._id}/email-guide?kind=invoice`, t.vendor2)).status === 404);
        const issuedMail = await EmailMessage.findOne({ event: 'po.issued', 'links.purchaseOrder': docFlow.po._id });
        check('email guide: the PO email tells the vendor how to email the invoice', !!issuedMail && issuedMail.bodyText.includes(`Send your final invoice: To: Finance (${financeEmail}) · CC: the Pulse Save mailbox (office@hospital.test). Reply directly to this email with the invoice attached, or send a new email with the subject "Invoice - `), issuedMail?.bodyText);
        const recentOut = await EmailMessage.find({ direction: 'OUT' }).sort({ createdAt: -1 }).limit(40);
        check('spam: workflow subjects are plain, under 90 characters, with "| Pulse Save" only at the end', recentOut.every((m) => m.subject.length <= 90 && m.subject.indexOf('|') === m.subject.lastIndexOf('|') && (!m.subject.includes('|') || m.subject.endsWith(' | Pulse Save')) && m.subject !== m.subject.toUpperCase()), recentOut.map((m) => m.subject).filter((x) => x.length > 90));
        check('spam: every email has a plain-text part', recentOut.every((m) => !!m.bodyText?.trim()));

        // Phase 89: Admin can open any waiting task, and do an approval step only with a reason
        const adminPr = await raisePr('Admin override PR', 'GOODS', 1, 30);
        const adminCard = (await call('GET', `/requisitions/${adminPr._id}/journey`, t.admin)).body;
        check('admin: the waiting approval step offers Admin the task', adminCard.steps.some((s: any) => s.state === 'current' && s.adminTask?.kind === 'pr' && s.adminTask.id === String(adminPr._id)), adminCard.steps);
        check('admin: no one else is offered it', !(await call('GET', `/requisitions/${adminPr._id}/journey`, t['hod.it'])).body.steps.some((s: any) => s.adminTask));
        check('admin: rejecting without a reason is refused', (await call('POST', `/requisitions/${adminPr._id}/reject`, t.admin, { remarks: '' })).status >= 400);
        const overridden = await call('POST', `/requisitions/${adminPr._id}/approve`, t.admin, {});
        const overrideStep = overridden.body.approvals?.find((a: any) => a.status === 'APPROVED');
        check('admin: approving needs no reason, and is recorded as an Admin override', overridden.status === 200 && overrideStep?.remarks === '(by Admin override)', overridden.body.approvals);
        check('admin: the card shows the Admin override', (await call('GET', `/requisitions/${adminPr._id}/journey`, t.admin)).body.steps.some((s: any) => s.approval?.override === true));
        check('admin: no override on vendor, receipt or payment steps', !(await call('GET', `/requisitions/${docFlow.pr._id}/journey`, t.admin)).body.steps.some((s: any) => s.adminTask));
        await settled();
        check('documents: verifying twice is refused', (await call('POST', `/mail/documents/${docFlow.po._id}/verify`, t.finance, {})).status === 422);

        // A person settles what the sync would not
        const vague = (await saved(vagueInvoice))!;
        check('documents: the Store cannot set a document', (await call('POST', `/mail/${vague._id}/document`, t.store, { type: 'INVOICE', number: docFlow.po.poNumber })).status === 403);
        const manual = await call('POST', `/mail/${vague._id}/document`, t.finance, { type: 'INVOICE', number: docFlow.pr.prNumber });
        check('documents: Finance attaches it by PR number', manual.status === 200 && manual.body.document?.type === 'INVOICE' && manual.body.document.source === 'manual' && manual.body.document.purchaseOrder === String(docFlow.po._id), manual.body.document);
        check('documents: a document needs the order it belongs to', (await call('POST', `/mail/${vague._id}/document`, t.finance, { type: 'GRN' })).status === 422);
        const none = await call('POST', `/mail/${vague._id}/document`, t.procurement, { type: 'NONE' });
        check('documents: and can say it is not a document', none.status === 200 && none.body.document?.type === 'NONE' && (await call('GET', `/mail/documents?po=${docFlow.po._id}`, t.finance)).body.INVOICE.length === 2);
      }

      check('mail: the Store does not see an approval request it had no part in', !(await outIds('store')).includes(String(prApproval._id)) && !(await inIds('store')).includes(String(prApproval._id)));
      check('company mailbox: Procurement still sees the approval request under Sent (Gmail\u2019s direction)', (await outIds('procurement')).includes(String(prApproval._id)) && !(await inIds('procurement')).includes(String(prApproval._id)));
      check('mail: the list says which view it is', (await list('', 'procurement')).body.view === 'company' && (await list('', 'auditor')).body.view === 'company' && (await list('', 'requester')).body.view === 'personal' && (await list('', 'finance')).body.view === 'personal');
      check('mail: another department\u2019s HOD cannot read the PO reply', !ids(await list('?direction=IN', 'hod.ops')).includes(String(replied!._id)) && (await call('GET', `/mail/${replied!._id}`, t['hod.ops'])).status === 404);
      check('mail: the HOD of the PR\u2019s department can', (await inIds('hod.it')).includes(String(replied!._id)));
      check('mail: the requester cannot change mail', (await call('POST', `/mail/${replied!._id}/status`, t.requester, { status: 'REVIEWED' })).status === 403);

      // Sent by me and to me: Received only
      const selfMail = await EmailMessage.create({ direction: 'OUT', from: { email: 'office@hospital.test' }, to: [{ name: 'Riya', email: 'requester@p2p.local' }], subject: 'A copy for you', snippet: 'Copy', bodyText: 'Copy', receivedAt: new Date(), sendStatus: 'SENT', triggeredBy: requesterUser._id, recipientUserIds: [requesterUser._id], category: 'OTHER', status: 'REVIEWED' });
      check('my mail: an email both triggered by and addressed to the person is under Received only', (await inIds('requester')).includes(String(selfMail._id)) && !(await outIds('requester')).includes(String(selfMail._id)));
      await selfMail.deleteOne();

      // A group email: one HOD per department, and Finance and the Store are single accounts, so a team email goes to
      // Procurement ("ready for sourcing"). Every account is recorded, and each keeps its own read state.
      const buyer2 = await User.create({ name: 'Second Buyer', email: 'procurement2@p2p.local', password: PASSWORD, role: 'PROCUREMENT' });
      t.procurement2 = await login('procurement2');
      const groupPr = (await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Group approval', priority: 'LOW', items: [{ description: 'Stapler', quantity: 1, uom: 'EA', estimatedUnitPrice: 50 }] })).body;
      await call('POST', `/requisitions/${groupPr._id}/submit`, t.requester);
      await settled();
      await call('POST', `/requisitions/${groupPr._id}/approve`, t['hod.it'], { remarks: 'OK' });
      await settled();
      const groupMail = (await EmailMessage.findOne({ event: 'pr.ready', 'links.purchaseRequisition': groupPr._id }))!;
      const buyers = await User.find({ role: 'PROCUREMENT', isActive: true }).select('_id');
      check('mail: a team email records every account it went to', !!groupMail && buyers.length >= 2 && (groupMail.recipientUserIds ?? []).length === buyers.length && buyers.every((b) => (groupMail.recipientUserIds ?? []).some((r) => r.equals(b._id))), groupMail?.recipientUserIds);
      await call('GET', `/mail/${groupMail._id}`, t.procurement2);
      const unreadFor = async (who: string) => ((await list('?direction=OUT', who)).body.items as { id: string; unread: boolean }[]).find((m) => m.id === String(groupMail._id))?.unread;
      check('mail: opening it marks it read for that person only', (await unreadFor('procurement2')) === false && (await unreadFor('procurement')) === true);
      await User.updateOne({ _id: buyer2._id }, { $set: { isActive: false } });

      // The badge counts exactly the Received tab's unread mail, and "mark all read" clears that same set
      for (const who of ['requester', 'hod.it', 'finance', 'store', 'procurement']) {
        const c = await counts(who);
        const sentUnread = (await Promise.all([1, 2, 3, 4].map((page) => list(`?direction=OUT&unread=1&page=${page}`, who)))).flatMap((r) => r.body.items as { sendStatus: string }[]).filter((m) => m.sendStatus === 'SENT').length;
        check(`my mail: ${who}\u2019s badges match their tabs`, c.received === (await list('?direction=IN&unread=1&work=1', who)).body.total && c.sent === sentUnread, [c, sentUnread]);
      }
      check('my mail: the HOD\u2019s Received badge counts the approval request', (await counts('hod.it')).received >= 1);
      const requesterBefore = await counts('requester');
      check('my mail: mark all read clears the HOD\u2019s Received tab', (await call('POST', '/mail/read-all', t['hod.it'], { direction: 'IN' })).status === 200 && (await counts('hod.it')).received === 0 && (await list('?direction=IN&unread=1&work=1', 'hod.it')).body.total === 0);
      check('my mail: ...and nobody else\u2019s', (await counts('requester')).received === requesterBefore.received);

      // Finance stays scoped: no vendor quotes on an open RFQ, in either tab; vendors still have no Mailbox
      check('my mail: Finance cannot see a vendor quote on an RFQ in either tab', !(await inIds('finance')).includes(String(q!._id)) && !(await outIds('finance')).includes(String(q!._id)) && (await call('GET', `/mail/${q!._id}`, t.finance)).status === 404);
      check('my mail: vendors are still refused, whichever tab', (await list('?direction=IN', 'vendor1')).status === 403 && (await list('?direction=OUT', 'vendor2')).status === 403 && (await call('GET', '/mail/unread', t.vendor1)).status === 403);

      // A reply is linked by its headers only when Gmail verified the sender or it came from someone the email went to
      const replyTo = (from: string, verified: boolean) => deliver({ from, subject: `Re: ${prApproval.subject}`, body: 'About this requisition.', verified, inReplyTo: prApproval.messageIdHeader, threadId: prApproval.gmailThreadId });
      const fromStranger = replyTo('Someone <someone@elsewhere.test>', false);
      const fromRecipient = replyTo('Harish <hod.it@p2p.local>', false);
      const fromVerified = replyTo('Partner <partner@verified.test>', true);
      await sync();
      const strangerDoc = await saved(fromStranger);
      check('reply: an unverified reply from someone it was not sent to is only suggested', !strangerDoc?.links?.purchaseRequisition && strangerDoc?.matchMethod !== 'reply' && !!strangerDoc?.suggestions.some((sg) => sg.kind === 'purchaseRequisition' && String(sg.id) === String(flow.pr._id) && sg.label.includes('reply to')), strangerDoc && { links: strangerDoc.links, suggestions: strangerDoc.suggestions });
      check('reply: a reply from one of its recipients is linked', String((await saved(fromRecipient))?.links?.purchaseRequisition) === String(flow.pr._id) && (await saved(fromRecipient))?.matchMethod === 'reply');
      check('reply: a reply from a verified sender is linked', String((await saved(fromVerified))?.links?.purchaseRequisition) === String(flow.pr._id) && (await saved(fromVerified))?.matchMethod === 'reply');

      // The footer says what a reply can and cannot do
      check('footer: internal emails say replies do not approve anything, except the approval request', footerFor('INTERNAL', 'pr:1').endsWith("Approve or reject in Pulse Save: replies don't change the requisition.") && footerFor('INTERNAL', 'po:1:internal').endsWith("replies don't change the purchase order.") && prApproval.bodyText.includes('To approve, reply "Approved" from this email address; to send it back, reply "Reject: <your reason>".') && footerFor('INTERNAL', 'pr:1', 'pr.approval').endsWith("Any other reply doesn't change the requisition.") && !prApproval.bodyText.includes('Vendor Portal'));
      check('footer: vendor emails say quotes go through the portal', footerFor('VENDOR', 'rfq:1').includes('Submit quotes through the Vendor Portal: emailed quotes are not counted as bids.') && !!issued?.bodyText.includes('Submit quotes through the Vendor Portal: emailed quotes are not counted as bids.') && !!issued?.bodyHtml?.includes('emailed quotes are not counted as bids'));

      // Reserved test addresses are never emailed; real ones on the same email still are
      check('reserved: test and documentation domains are recognised', ['a@p2p.local', 'b@shop.test', 'c@vendor.example', 'd@example.com', 'e@mail.example.org', 'F@X.LOCAL'].every(isReservedAddress) && !['f@hospital.org', 'g@gmail.com', 'h@local.in', 'i@testing.com', 'j@example.co'].some(isReservedAddress));
      setSkipReservedAddresses(true);
      const sentBefore = fake.mail.sent.length;
      const outbound = (subject: string, to: { email: string }[]) => EmailMessage.create({ direction: 'OUT', from: { email: 'office@hospital.test' }, to, subject, snippet: subject, bodyText: subject, receivedAt: new Date(), sendStatus: 'QUEUED', threadKey: `test:${subject}`, recipientUserIds: [], category: 'OTHER', status: 'REVIEWED' });
      const allReserved = await outbound('Only demo addresses', [{ email: 'hod.it@p2p.local' }, { email: 'x@shop.test' }]);
      const mixed = await outbound('Some real addresses', [{ email: 'real.person@hospital.org' }, { email: 'demo@p2p.local' }]);
      await drainOutbox(Date.now() + 5000, [allReserved._id, mixed._id]);
      const skipped = await EmailMessage.findById(allReserved._id);
      const mixedMime = fake.mail.sent[fake.mail.sent.length - 1].mime;
      check('reserved: an email only to demo addresses is not sent, and says so', skipped?.sendStatus === 'SKIPPED' && skipped?.lastSendError === 'reserved_address' && fake.mail.sent.length === sentBefore + 1, skipped && { status: skipped.sendStatus });
      check('reserved: an email to real and demo addresses goes to the real ones only', (await EmailMessage.findById(mixed._id))?.sendStatus === 'SENT' && /^To: .*real\.person@hospital\.org/m.test(mixedMime) && !mixedMime.includes('demo@p2p.local'));
      setSkipReservedAddresses(false);
      await EmailMessage.deleteMany({ _id: { $in: [allReserved._id, mixed._id] } });

      // No department, no HOD: never every HOD in the hospital
      const { PurchaseRequisition } = await import('../src/models/PurchaseRequisition');
      const orphan = (await call('POST', '/requisitions', t.requester, { department: it._id, title: 'Orphan PR', priority: 'LOW', items: [{ description: 'Pens', quantity: 1, uom: 'EA', estimatedUnitPrice: 10 }] })).body;
      // Creating it already emailed its HOD (after the response): wait for that, then start again without a department
      await settled();
      await EmailMessage.deleteMany({ 'links.purchaseRequisition': orphan._id });
      await PurchaseRequisition.collection.updateOne({ _id: new Types.ObjectId(String(orphan._id)) }, { $set: { status: 'SUBMITTED' }, $unset: { department: '' } });
      await notifyRecord('requisition', String(orphan._id));
      check('hod: a PR with no department emails no HOD at all', (await EmailMessage.countDocuments({ 'links.purchaseRequisition': orphan._id, event: 'pr.approval' })) === 0);
      await PurchaseRequisition.collection.updateOne({ _id: new Types.ObjectId(String(orphan._id)) }, { $set: { department: new Types.ObjectId(String(it._id)) } });
      await notifyRecord('requisition', String(orphan._id));
      const orphanMail = await EmailMessage.findOne({ 'links.purchaseRequisition': orphan._id, event: 'pr.approval' });
      check('hod: ...while with its department it emails that department\u2019s HOD only', !!orphanMail && orphanMail.to.map((a) => a.email).join() === 'hod.it@p2p.local' && orphanMail.recipientUserIds?.map(String).join() === String(hodUser._id), orphanMail?.to);
      await EmailMessage.deleteMany({ 'links.purchaseRequisition': orphan._id });
      await PurchaseRequisition.deleteOne({ _id: orphan._id });

      // The backfill: sent email from before recipients were recorded is matched by address until it is filled in
      await EmailMessage.updateMany({ _id: { $in: [prApproval._id, issued!._id] } }, { $unset: { recipientUserIds: '' } });
      check('backfill: older mail is still found by address meanwhile', (await inIds('hod.it')).includes(String(prApproval._id)));
      const dryFill = await backfillRecipientUserIds({ apply: false });
      const itemOf = (items: { id: string; users: string[] }[], id: unknown) => items.find((i) => i.id === String(id));
      check('backfill: the dry run lists them with the accounts found, and changes nothing',
        itemOf(dryFill, prApproval._id)?.users.join() === hodUser.name && itemOf(dryFill, issued!._id)?.users.length === 0 && (await EmailMessage.countDocuments({ _id: { $in: [prApproval._id, issued!._id] }, recipientUserIds: { $exists: true } })) === 0, dryFill);
      const filled = await backfillRecipientUserIds({ apply: true });
      check('backfill: --apply records them (a vendor email gets an empty list)', !!itemOf(filled, prApproval._id) && filled.every((i) => i.done) && (await EmailMessage.findById(prApproval._id))?.recipientUserIds?.map(String).join() === String(hodUser._id) && (await EmailMessage.findById(issued!._id))?.recipientUserIds?.length === 0, filled);
      check('backfill: the HOD still finds it under Received, now by account', (await inIds('hod.it')).includes(String(prApproval._id)));
      check('backfill: running it again changes nothing', (await backfillRecipientUserIds({ apply: true })).length === 0);
      check('mail: the requester cannot change mail', (await call('POST', `/mail/${replied!._id}/status`, t.requester, { status: 'REVIEWED' })).status === 403);

      // Senders are recognised from registered vendors and active users automatically; the Settings list is for extra addresses
      const { matchSender } = await import('../src/services/mailMatch.service');
      const vendorRecord = (await Vendor.findOne({ email: vendor1Email.toLowerCase() }))!;
      check('mail: a registered vendor\u2019s own email is recognised without being listed', ((await matchSender(vendor1Email, [])).vendor?.toString()) === String(vendorRecord._id));
      check('mail: an active user\u2019s email is recognised as internal', (await matchSender('hod.it@p2p.local', [])).type === 'INTERNAL');
      await User.updateOne({ email: 'hod.ops@p2p.local' }, { $set: { isActive: false } });
      check('mail: a deactivated user\u2019s email is no longer trusted', (await matchSender('hod.ops@p2p.local', [])).type === 'UNKNOWN');
      await User.updateOne({ email: 'hod.ops@p2p.local' }, { $set: { isActive: true } });

      // "View Email Thread (n)" on journey cards: the count is the emails the drawer lists, for that person
      const cardFor = async (who: string) => (await call('GET', `/requisitions/${flow.pr._id}/journey`, t[who])).body;
      const procCard = await cardFor('procurement');
      check('mail: a journey card carries its email count', procCard && procCard.emailCount === (await call('GET', `/mail/record?pr=${procCard.prId}&rfq=${procCard.rfqId}&po=${procCard.poId}`, t.procurement)).body.length && procCard.emailCount > 0, procCard?.emailCount);
      const reqCard = await cardFor('requester');
      check('mail: the requester\u2019s card counts only what they may see', reqCard && reqCard.emailCount === (await call('GET', `/mail/record?pr=${reqCard.prId}&rfq=${reqCard.rfqId}&po=${reqCard.poId}`, t.requester)).body.length && reqCard.emailCount < procCard.emailCount, [reqCard?.emailCount, procCard?.emailCount]);
      // Its unread count is the server's, for that person, and drops as soon as one is opened
      const cardMail = (await call('GET', `/mail/record?pr=${reqCard.prId}&rfq=${reqCard.rfqId}&po=${reqCard.poId}`, t.requester)).body as { id: string; unread: boolean }[];
      check('mail: a journey card carries the person\u2019s unread count', reqCard.emailUnread === cardMail.filter((m) => m.unread).length, [reqCard.emailUnread, cardMail.filter((m) => m.unread).length]);
      const firstUnread = cardMail.find((m) => m.unread);
      if (firstUnread) await call('GET', `/mail/${firstUnread.id}`, t.requester);
      check('mail: opening one lowers it by one, for that person only', !firstUnread || ((await cardFor('requester')).emailUnread === reqCard.emailUnread - 1 && (await cardFor('procurement')).emailUnread === procCard.emailUnread), firstUnread && [(await cardFor('requester')).emailUnread, reqCard.emailUnread]);
      const vendorCard = ((await call('GET', '/journey', t.vendor1)).body.tracks as any[]).find((tr) => tr.poId === String(flow.po._id));
      check('mail: vendors get no email count on their cards', !vendorCard || vendorCard.emailCount === undefined, vendorCard?.emailCount);

      // Breadcrumbs on the journey: staff see every email, a vendor only their own
      const track = (extra: object) => ({ id: 'x', reference: 'x', title: 'x', message: '', yourAction: false, startedAt: new Date(), steps: ['HOD approval', 'RFQ published', 'RFQ received', 'PO generated', 'PO received', 'Goods receipt & inspection'].map((label) => ({ label, status: '', state: 'done' as const })), ...extra });
      const me = async (who: string) => (await call('GET', '/auth/me', t[who])).body;
      const staffSees = (await attachEmails([track({ prId: String(flow.pr._id), rfqId: String(flow.rfq._id), poId: String(flow.po._id) })], { ...(await me('procurement')), id: (await me('procurement'))._id }))[0];
      const stepEmails = (tr: typeof staffSees, label: string) => tr.steps.find((s) => s.label === label)?.emails ?? [];
      check('journey: staff see an email breadcrumb on each step that sent one', stepEmails(staffSees, 'HOD approval').some((e) => e.to === 'HOD') && stepEmails(staffSees, 'PO generated').some((e) => e.what === 'PO email' && e.to === 'TechNova Systems Pvt Ltd') && stepEmails(staffSees, 'Goods receipt & inspection').length === 1 && stepEmails(staffSees, 'RFQ published').some((e) => e.to === 'the vendor' && e.count >= 2), staffSees.steps);
      const v1 = await me('vendor1');
      const vendorSees = (await attachEmails([track({ rfqId: String(flow.rfq._id), poId: String(flow.po._id) })], { ...v1, id: v1._id, vendor: vendor1 }))[0];
      check('journey: a vendor sees only their own emails, under their own step names', stepEmails(vendorSees, 'PO received').length === 1 && stepEmails(vendorSees, 'RFQ received')[0]?.count === 1 && !stepEmails(vendorSees, 'HOD approval').length, vendorSees.steps);
      const v2 = await me('vendor2');
      const otherVendor = (await attachEmails([track({ rfqId: String(flow.rfq._id), poId: String(flow.po._id) })], { ...v2, id: v2._id, vendor: vendor2 }))[0];
      check('journey: another vendor never sees the winner\u2019s emails', !stepEmails(otherVendor, 'PO received').length && stepEmails(otherVendor, 'RFQ received')[0]?.count === 1, otherVendor.steps);
      check('journey: the API still answers with breadcrumbs added', (await call('GET', '/journey', t.procurement)).status === 200);

      // Header values cannot add headers
      const mime = buildMime({ from: { name: 'Pulse Save', email: 'office@hospital.test' }, to: [{ name: 'Evil\r\nBcc: x@evil.test', email: 'v@x.test' }], subject: 'Hi\r\nBcc: y@evil.test ₹', text: 't', html: '<b>t</b>' });
      const head = mime.split('\r\n\r\n')[0];
      check('mail: line breaks in names and subjects cannot inject headers', !/^Bcc:/im.test(head) && /^Subject: =\?UTF-8\?B\?/m.test(head), head);
      check('mail: every email says where replies go', /^Reply-To: .*office@hospital\.test/m.test(head), head);

      // GRN photos: in Drive when it is connected, streamed only to those who may see the GRN
      const grnSaved = await GoodsReceipt.findById(grn.body._id);
      check('grn: with Drive connected the photo moves to Drive', grnSaved?.photos.length === 0 && grnSaved?.photoFiles.length === 1 && grn.body.photos[0] === `/api/grn/${grn.body._id}/photos/0` && !JSON.stringify(grn.body).includes(grnSaved!.photoFiles[0].driveFileId), grn.body.photos);
      const photo = await raw(`/grn/${grn.body._id}/photos/0`, t.store);
      check('grn: the Store sees the Drive photo', photo.status === 200 && photo.type.startsWith('image/png') && photo.bytes.equals(Buffer.from(PHOTO.split(',')[1], 'base64')));
      check('grn: its vendor sees it too', (await raw(`/grn/${grn.body._id}/photos/0`, t.vendor1)).status === 200);
      check('grn: another vendor cannot', (await raw(`/grn/${grn.body._id}/photos/0`, t.vendor2)).status === 404);
      check('grn: a requester cannot', (await raw(`/grn/${grn.body._id}/photos/0`, t.requester)).status === 403);
      check('grn: signed out cannot', (await raw(`/grn/${grn.body._id}/photos/0`)).status === 401);
      fake.mailFlags.uploadFail = true;
      const kept = await call('POST', '/grn', t.store, { ...grnFor(flow.po, { receivedQty: 1, acceptedQty: 1 }, 'MAIL-GRN-2'), photos: [PHOTO] });
      fake.mailFlags.uploadFail = false;
      check('grn: if Drive fails the GRN is still recorded with its photo kept', kept.status === 201 && kept.body.photos[0] === PHOTO, kept.body.photos);

      // Moving the photos already stored into Drive: in batches, safe to repeat
      const photoCounts = async () => new Map(((await call('GET', '/grn', t.store)).body as { _id: string; photos: string[] }[]).map((g) => [g._id, g.photos.length]));
      const countsBefore = await photoCounts();
      check('grn: the status counts GRNs still keeping photos', (await status()).drive.grnsWithStoredPhotos >= 2);
      check('grn: only the Admin can move photos', (await call('POST', '/admin/integrations/drive/migrate-photos', t.store)).status === 403);
      let moved = 0;
      for (let i = 0; i < 10; i++) {
        const run = await call('POST', '/admin/integrations/drive/migrate-photos', t.admin);
        moved += run.body.photos;
        if (!run.body.remaining) break;
      }
      const countsAfter = await photoCounts();
      check('grn: every stored photo moves to Drive and none is lost', moved >= 3 && (await GoodsReceipt.countDocuments({ 'photos.0': { $exists: true } })) === 0 && [...countsBefore].every(([id, n]) => countsAfter.get(id) === n), { moved });
      check('grn: moving again does nothing', (await call('POST', '/admin/integrations/drive/migrate-photos', t.admin)).body.photos === 0);
      check('grn: moved photos are served from Drive', (await raw(`/grn/${kept.body._id}/photos/0`, t.store)).status === 200);

      // ---- The send dialog: email status, preview, attachments chosen in the browser, and the confirmation after ----
      const callWith = async (method: string, path: string, token: string, body: unknown, headers: Record<string, string>) => {
        const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      };
      const outStatus = await call('GET', '/mail/outbound/status', t.store);
      check('send: staff learn that actions email, and from which address', outStatus.status === 200 && outStatus.body.enabled === true && outStatus.body.from.email === 'office@hospital.test' && outStatus.body.from.name === env.emailFromName, outStatus.body);
      check('send: vendors cannot ask', (await call('GET', '/mail/outbound/status', t.vendor1)).status === 403);

      const attachFlow = await acceptedPo('Mail attach gauze', 'GOODS', 2, 50);
      await settled();
      const attachIssued = (await EmailMessage.findOne({ event: 'po.issued', 'links.purchaseOrder': attachFlow.po._id }))!;
      const challan = deliver({ from: `TechNova <${vendor1Email}>`, subject: `Re: ${attachIssued.subject}`, body: 'Challan attached.', inReplyTo: attachIssued.messageIdHeader, threadId: attachIssued.gmailThreadId, attachments: [{ filename: 'challan.pdf', mimeType: 'application/pdf', size: 120 }] });
      await sync();
      const challanMail = (await saved(challan))!;
      check('send: the vendor\u2019s reply with a file is linked to the PO', String(challanMail.links?.purchaseOrder) === String(attachFlow.po._id), challanMail.links);
      const challanKey = `mail:${challanMail._id}:${challanMail.attachments[0]._id}`;
      const quoteKey = `mail:${q!._id}:${q!.attachments[0]._id}`;

      const preview = await call('GET', `/mail/outbound/preview?kind=goodsReceipt&id=${attachFlow.po._id}`, t.store);
      const offered = (preview.body?.attachables ?? []) as { key: string; name: string; selected: boolean; size: number }[];
      check('send: the preview names the vendor, the subject and the files that can go', preview.status === 200 && preview.body.recipients[0].email === vendor1Email && preview.body.subject === attachIssued.subject.replace('Purchase order issued', 'Delivery issue, action needed') && offered.some((a) => a.key === 'pdf:po' && a.selected && a.size > 500) && offered.some((a) => a.key === 'grn:photos') && offered.some((a) => a.key === challanKey && !a.selected), preview.body);
      check('send: another record\u2019s files (an RFQ quotation) are never offered', !offered.some((a) => a.key === quoteKey));
      check('send: only the person who takes the action may preview it', (await call('GET', `/mail/outbound/preview?kind=goodsReceipt&id=${attachFlow.po._id}`, t.procurement)).status === 403 && (await call('GET', `/mail/outbound/preview?kind=purchaseOrder&id=${attachFlow.po._id}`, t.procurement)).status === 200);
      const rfqPreview = await call('GET', `/mail/outbound/preview?kind=rfq&id=${attachFlow.rfq._id}`, t.procurement);
      check('send: an RFQ preview offers the RFQ PDF, and only that', rfqPreview.status === 200 && rfqPreview.body.attachables.length === 1 && rfqPreview.body.attachables[0].key === 'pdf:rfq' && rfqPreview.body.recipients.length >= 1, rfqPreview.body);

      const grnCount = await GoodsReceipt.countDocuments();
      const badKeys = await callWith('POST', '/grn', t.store, { ...grnFor(attachFlow.po, { receivedQty: 1, acceptedQty: 1 }, 'ATT-GRN-0') }, { 'X-Email-Attachments': '../../etc/passwd' });
      check('send: a malformed attachment list is refused before anything is recorded', badKeys.status === 422 && (await GoodsReceipt.countDocuments()) === grnCount, badKeys.body);

      const attachGrn = await callWith('POST', '/grn', t.store, { ...grnFor(attachFlow.po, { receivedQty: 1, acceptedQty: 1, shortageReason: 'Rest later' }, 'ATT-GRN-1'), photos: [PHOTO] }, { 'X-Email-Attachments': `pdf:po,grn:photos,${challanKey},${quoteKey}` });
      check('send: the GRN is recorded with files chosen', attachGrn.status === 201, attachGrn.body);
      await settled();
      const grnMail = (await EmailMessage.findOne({ dedupeKey: `grn.recorded:${attachGrn.body._id}` }))!;
      const names = grnMail.outAttachments.map((a) => a.name);
      check('send: the email keeps the PO PDF, the photos and the vendor\u2019s file, and drops the other record\u2019s quotation', grnMail.sendStatus === 'SENT' && names.includes(`${attachFlow.po.poNumber}.pdf`) && names.some((n) => n.includes('photos (1)')) && names.includes('challan.pdf') && !names.includes('quote.pdf'), names);
      const lastMime = fake.mail.sent[fake.mail.sent.length - 1].mime;
      check('send: it goes as multipart/mixed with the files attached', /^Content-Type: multipart\/mixed/m.test(lastMime) && lastMime.includes(`filename="${attachFlow.po.poNumber}.pdf"`) && lastMime.includes('filename="challan.pdf"') && lastMime.includes('JVBERi0xLj') && !lastMime.includes('quote.pdf'), lastMime.slice(0, 400));
      check('send: the vendor\u2019s file is the real bytes from Gmail or Drive', lastMime.includes(Buffer.from(`bytes of ${challan}-att-0`).toString('base64')) && lastMime.includes(PHOTO.split(',')[1].slice(0, 40)));

      const recent = await call('GET', `/mail/outbound/recent?kind=goodsReceipt&id=${attachFlow.po._id}`, t.store);
      check('send: the confirmation lists what the Store\u2019s action just sent', recent.status === 200 && recent.body.some((e: { id: string; sendStatus: string; to: { email: string }[]; attachments: string[] }) => e.id === String(grnMail._id) && e.sendStatus === 'SENT' && e.to[0].email === vendor1Email && e.attachments.includes('challan.pdf')), recent.body);
      const othersRecent = await call('GET', `/mail/outbound/recent?kind=goodsReceipt&id=${attachFlow.po._id}`, t.procurement);
      check('send: nobody else\u2019s sends are reported to them', othersRecent.status === 200 && !othersRecent.body.some((e: { id: string }) => e.id === String(grnMail._id)));
      const noFiles = await call('POST', '/grn', t.store, grnFor(attachFlow.po, { receivedQty: 1, acceptedQty: 1 }, 'ATT-GRN-2'));
      await settled();
      check('mail: a delivery that completes the order with nothing rejected sends the vendor no email', noFiles.status === 201 && !(await EmailMessage.findOne({ dedupeKey: `grn.recorded:${noFiles.body._id}` })), noFiles.body);

      // The generated PDF is a well-formed file: every offset in its cross-reference table points at its object
      const { buildPdf, purchaseOrderPdf } = await import('../src/services/pdf.service');
      const poPdf = (await purchaseOrderPdf(String(attachFlow.po._id)))!;
      const pdfText = poPdf.data.toString('latin1');
      const xrefAt = Number(pdfText.match(/startxref\n(\d+)/)?.[1]);
      const offsets = [...pdfText.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
      check('pdf: a PO PDF is a valid PDF with a correct cross-reference table', pdfText.startsWith('%PDF-1.4') && pdfText.trimEnd().endsWith('%%EOF') && pdfText.slice(xrefAt).startsWith('xref') && offsets.length >= 6 && offsets.every((o, i) => pdfText.slice(o).startsWith(`${i + 1} 0 obj`)) && pdfText.includes(attachFlow.po.poNumber), offsets);
      const longPdf = buildPdf('Long (test) \\ ₹', Array.from({ length: 150 }, (_, i) => ({ text: `Line ${i} (with brackets) and a backslash \\ and ₹ rupees` })));
      const longText = longPdf.toString('latin1');
      check('pdf: long documents run onto more pages, and special characters are escaped', /\/Count [3-9]/.test(longText) && longText.includes('\\(with brackets\\)') && longText.includes('INR ') && !/[^\x00-\xff]/.test(longText));

      // The daily cron
      check('cron: refused without CRON_SECRET set', (await raw('/cron/mail')).status === 401);
      env.cronSecret = 'cron-test-secret';
      check('cron: refused with the wrong secret', (await raw('/cron/mail', 'wrong')).status === 401);
      fake.mail.messages.get(quietReport).labelIds = ['INBOX']; // moved out of Spam in Gmail; the sync is not told
      const cron = await fetch(`${base}/cron/mail`, { headers: { Authorization: 'Bearer cron-test-secret' } });
      const cronBody = (cron.status === 200 ? await cron.json() : {}) as { sync?: string; reconciled?: number | null };
      check('cron: runs with the secret', cron.status === 200 && 'sync' in cronBody);
      check('cron: the daily reconcile mirrors a folder move the sync missed', (cronBody.reconciled ?? 0) >= 1 && (await saved(quietReport))?.category !== 'SPAM' && (await saved(quietReport))?.gmailSpam === false, cronBody);
      env.cronSecret = undefined;

      const finalStatus = await status();
      check('settings: status shows the sync and the providers', !!finalStatus.gmail.lastSyncAt && finalStatus.emailProvider === 'gmail' && typeof finalStatus.geminiConfigured === 'boolean', finalStatus.gmail);
      check('mail: no token, key or raw Drive id field is ever in an API answer', !/fake-access|fake-refresh|driveFileId/.test(JSON.stringify([finalStatus, (await list()).body, (await call('GET', `/mail/${q!._id}`, t.procurement)).body])));
      env.emailProvider = 'off';
      // ---- Direct file uploads to Google Drive, on every record that takes a document ---------------------
      {
        const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF');
        const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of png')]);
        const send = async (path: string, token: string, data: Buffer, type: string, name: string) => {
          const res = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': type, 'X-File-Name': encodeURIComponent(name) }, body: data });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        };
        const filesBefore = fake.files.size;
        const prUp = await raisePr('Upload test PR', 'GOODS', 1, 10);
        const prFile = await send(`/requisitions/${prUp._id}/files`, t.requester, pdfBytes, 'application/pdf', 'Quotation (final).pdf');
        check('upload: the requester attaches a PDF to their PR, saved in Drive', prFile.status === 201 && prFile.body.files?.length === 1 && prFile.body.files[0].name === 'Quotation (final).pdf' && fake.files.size === filesBefore + 1, prFile.body);
        check('upload: the file goes in a subfolder of the app folder', fake.calls.savedFolderIds.length > 0);
        // Phase 119: Finance attaches a payment receipt on release; it goes with the vendor's email as its own file
        const receipt = await send(`/treasury/payments/${paymentId}/files`, t.finance, pdfBytes, 'application/pdf', 'UTR-123.pdf');
        const receiptByStore = await send(`/treasury/payments/${paymentId}/files`, t.store, pdfBytes, 'application/pdf', 'UTR-x.pdf');
        const { resolveAttachments } = await import('../src/services/outboundAttachments.service');
        const { Payment } = await import('../src/models/Payment');
        const paid = (await Payment.findById(paymentId).select('invoice'))!;
        const receiptId = receipt.body.files?.at(-1)?._id;
        const resolvedReceipt = await resolveAttachments([`payfile:${paymentId}:${receiptId}`], { invoice: paid.invoice });
        const otherInvoice = await resolveAttachments([`payfile:${paymentId}:${receiptId}`], { invoice: new Types.ObjectId() });
        check('payment receipt: Finance uploads it (Store may not), and it is attached to that payment’s email only', receipt.status === 201 && receipt.body.files?.at(-1)?.name === 'UTR-123.pdf' && receiptByStore.status === 403 && resolvedReceipt.length === 1 && resolvedReceipt[0].key.startsWith('drive:') && resolvedReceipt[0].name === 'UTR-123.pdf' && otherInvoice.length === 0, { status: receipt.status, resolvedReceipt });
        const prView = (await call('GET', `/requisitions/${prUp._id}`, t['hod.it'])).body;
        check('upload: the PR lists the file, without its Drive id', prView.files?.length === 1 && !('driveFileId' in prView.files[0]), prView.files);
        const fileId = prFile.body.files[0]._id;
        const got = await raw(`/requisitions/${prUp._id}/files/${fileId}`, t['hod.it']);
        check('upload: the HOD opens it, the same bytes, as a download', got.status === 200 && got.bytes.equals(pdfBytes) && got.type.startsWith('application/pdf') && /attachment/.test(got.disposition));
        check('upload: a vendor cannot open a PR file', (await raw(`/requisitions/${prUp._id}/files/${fileId}`, t.vendor1)).status === 403);
        check('upload: another requester\u2019s PR is not found', (await raw(`/requisitions/${prUp._id}/files/${fileId}`, t['hod.ops'])).status === 404);
        check('upload: a text file is refused', (await send(`/requisitions/${prUp._id}/files`, t.requester, Buffer.from('hello'), 'text/plain', 'notes.txt')).status === 422);
        check('upload: a file that is not what its name says is refused', (await send(`/requisitions/${prUp._id}/files`, t.requester, Buffer.from('MZ not a pdf'), 'application/pdf', 'invoice.pdf')).status === 422);
        const big = await send(`/requisitions/${prUp._id}/files`, t.requester, Buffer.concat([pdfBytes, Buffer.alloc(4 * 1024 * 1024 + 2048)]), 'application/pdf', 'huge.pdf');
        check('upload: a file over 4 MB is refused with a clear message', (big.status === 413 || big.status === 422) && /4 MB/.test(big.body.message ?? ''), big);
        check('upload: an empty upload is refused', (await send(`/requisitions/${prUp._id}/files`, t.requester, Buffer.alloc(0), 'application/pdf', 'empty.pdf')).status === 400);
        await IntegrationSettings.updateOne({ key: 'default' }, { $set: { driveNeedsReconnect: true } });
        const offline = await send(`/requisitions/${prUp._id}/files`, t.requester, pdfBytes, 'application/pdf', 'a.pdf');
        check('upload: without Drive connected it says so and suggests a link', offline.status === 422 && /Google Drive is not connected/.test(offline.body.message) && /link/.test(offline.body.message), offline.body);
        await IntegrationSettings.updateOne({ key: 'default' }, { $set: { driveNeedsReconnect: false } });

        // Vendor licences: a file or a link
        const vendorDoc = await call('POST', '/vendors/me/documents', t.vendor1, { type: 'OTHER', number: 'GST-UPLOAD-1', expiryDate: new Date(Date.now() + 400 * 86_400_000).toISOString() });
        const docId = vendorDoc.body.documents.at(-1)._id;
        const docFile = await send(`/vendors/me/documents/${docId}/file`, t.vendor1, pngBytes, 'image/png', 'gst.png');
        check('upload: a vendor uploads a licence copy instead of a link', docFile.status === 201 && docFile.body.documents.at(-1).file?.name === 'gst.png' && !docFile.body.documents.at(-1).referenceUrl, docFile.body);
        check('upload: Procurement opens the vendor\u2019s copy', (await raw(`/vendors/${vendor1}/documents/${docId}/file`, t.procurement)).status === 200);
        check('upload: another vendor cannot', (await raw(`/vendors/${vendor1}/documents/${docId}/file`, t.vendor2)).status === 404);
        const linkDoc = await call('POST', '/vendors/me/documents', t.vendor1, { type: 'OTHER', number: 'GST-LINK-1', expiryDate: new Date(Date.now() + 400 * 86_400_000).toISOString(), referenceUrl: 'https://example.com/gst.pdf' });
        check('upload: a link still works as before', linkDoc.status === 201 && linkDoc.body.documents.at(-1).referenceUrl === 'https://example.com/gst.pdf');
        await call('POST', `/vendors/${vendor1}/documents/${docId}/verify`, t.procurement, { decision: 'VERIFIED' });
        check('upload: a verified document\u2019s copy cannot be swapped', (await send(`/vendors/me/documents/${docId}/file`, t.vendor1, pdfBytes, 'application/pdf', 'other.pdf')).status === 422);

        // RFQ documents and quotes
        const upPr = await approvedPr('Upload RFQ PR', 'GOODS', 1, 10);
        const upRfq = await publishedRfq('Upload RFQ', upPr._id);
        const rfqFile = await send(`/sourcing/rfqs/${upRfq._id}/files`, t.procurement, pdfBytes, 'application/pdf', 'spec.pdf');
        check('upload: Procurement attaches a specification to the RFQ', rfqFile.status === 201);
        const vendorRfq = ((await call('GET', '/sourcing/rfqs', t.vendor1)).body as { _id: string; files?: { _id: string }[] }[]).find((r) => r._id === upRfq._id);
        check('upload: an invited vendor sees and opens the RFQ document', vendorRfq?.files?.length === 1 && (await raw(`/sourcing/rfqs/${upRfq._id}/files/${vendorRfq.files[0]._id}`, t.vendor1)).status === 200, vendorRfq);
        check('upload: a vendor cannot add RFQ documents', (await send(`/sourcing/rfqs/${upRfq._id}/files`, t.vendor1, pdfBytes, 'application/pdf', 'x.pdf')).status === 403);
        const upBid = (await placeBid(upRfq, 'vendor1', 9)).body;
        const quote = await send(`/sourcing/bids/${upBid._id}/files`, t.vendor1, pdfBytes, 'application/pdf', 'our-quote.pdf');
        check('upload: a vendor attaches their quotation to their bid', quote.status === 201 && quote.body.files.length === 1);
        const quoteId = quote.body.files[0]._id;
        check('upload: Procurement opens the quote; another vendor cannot', (await raw(`/sourcing/bids/${upBid._id}/files/${quoteId}`, t.procurement)).status === 200 && (await raw(`/sourcing/bids/${upBid._id}/files/${quoteId}`, t.vendor2)).status === 404);
        check('upload: another vendor cannot attach to that bid', (await send(`/sourcing/bids/${upBid._id}/files`, t.vendor2, pdfBytes, 'application/pdf', 'x.pdf')).status === 404);
        const myBid = (await call('GET', `/sourcing/rfqs/${upRfq._id}/bids`, t.vendor1)).body;
        check('upload: the vendor sees the quote on their own bid', JSON.stringify(myBid).includes('our-quote.pdf'));

        // PO, GRN and invoice documents
        const upFlow = await acceptedPo('Upload flow masks', 'GOODS', 1, 40);
        check('upload: Procurement attaches a PO copy; its vendor opens it', (await send(`/purchase-orders/${upFlow.po._id}/files`, t.procurement, pdfBytes, 'application/pdf', 'signed-po.pdf')).status === 201 && (await raw(`/purchase-orders/${upFlow.po._id}/files/${(await call('GET', `/purchase-orders/${upFlow.po._id}`, t.vendor1)).body.files[0]._id}`, t.vendor1)).status === 200);
        const upGrn = await call('POST', '/grn', t.store, grnFor(upFlow.po, { receivedQty: 1, acceptedQty: 1 }, 'CH-UPLOAD'));
        const grnFile = await send(`/grn/${upGrn.body._id}/files`, t.store, pngBytes, 'image/png', 'challan.png');
        check('upload: the Store attaches the delivery challan to the GRN; Finance opens it', grnFile.status === 201 && (await raw(`/grn/${upGrn.body._id}/files/${grnFile.body.files[0]._id}`, t.finance)).status === 200);
        check('upload: only the Store adds GRN documents', (await send(`/grn/${upGrn.body._id}/files`, t.procurement, pdfBytes, 'application/pdf', 'x.pdf')).status === 403);
        const upInvoice = await call('POST', '/invoices', t.vendor1, billOf(upFlow.po, 'UP-INV-1', 1));
        const invFile = await send(`/invoices/${upInvoice.body._id}/files`, t.vendor1, pdfBytes, 'application/pdf', 'invoice.pdf');
        check('upload: the vendor attaches their invoice copy; Finance opens it', invFile.status === 201 && (await raw(`/invoices/${upInvoice.body._id}/files/${invFile.body.files[0]._id}`, t.finance)).status === 200);
        check('upload: another vendor cannot open it', (await raw(`/invoices/${upInvoice.body._id}/files/${invFile.body.files[0]._id}`, t.vendor2)).status === 404);

        // ---- Precision OCR auto-fill -------------------------------------------------------------------
        const { sanitiseOcr, parseAmount, normaliseReference } = await import('../src/services/ocr.service');
        check('ocr: amounts lose currency and lakh separators, and a misread letter becomes its digit', parseAmount('₹1,23,456.50') === 123456.5 && parseAmount('Rs. 12,500/-') === 12500 && parseAmount('1O.5') === 10.5 && parseAmount('18%') === 18 && parseAmount('twelve') === null && parseAmount('1.2.3') === null && parseAmount({}) === null);
        check('ocr: our reference numbers are put right, anything else is dropped', normaliseReference('po-2026-0OO12') === 'PO-2026-00012' && normaliseReference('MW-GRN-2O26-00I23') === 'MW-GRN-2026-00123' && normaliseReference('PO 2026 12') === null && normaliseReference('INVOICE-1') === null);
        const messy = sanitiseOcr({
          documentType: { value: 'INVOICE', confidence: 'high' },
          documentNumber: { value: '  TN/2026/0417 ', confidence: 'high' },
          referenceIds: [{ value: 'po-2026-0OO12', confidence: 'high' }, { value: 'not a ref', confidence: 'high' }, { value: 'PO-2026-00012', confidence: 'medium' }],
          vendorName: { value: 'श्री गणेश मेडिकल्स', confidence: 'high' },
          gstin: { value: '27aapfu0939f1zv', confidence: 'high' },
          documentDate: { value: '2026-02-30', confidence: 'high' },
          currency: { value: '₹', confidence: 'high' },
          lineItems: [
            { name: { value: 'Surgical gloves (हातमोजे)', confidence: 'high' }, hsn: { value: '4O15', confidence: 'high' }, quantity: { value: '10', confidence: 'high' }, rate: { value: '50.00', confidence: 'high' }, taxPercent: { value: '12', confidence: 'high' }, amount: { value: '560', confidence: 'high' } },
            { name: { value: 'Masks', confidence: 'high' }, quantity: { value: '5', confidence: 'high' }, rate: { value: '20', confidence: 'high' }, taxPercent: { value: '250', confidence: 'high' }, amount: { value: '999', confidence: 'high' } },
            { name: { value: '', confidence: 'high' } },
            'garbage',
          ],
          subtotal: { value: '600', confidence: 'high' },
          tax: { value: '72', confidence: 'high' },
          grandTotal: { value: '1,000', confidence: 'high' },
        });
        check('ocr: the answer is checked field by field', messy.documentType.value === 'INVOICE' && messy.documentNumber.value === 'TN/2026/0417' && messy.referenceIds.length === 1 && messy.referenceIds[0].value === 'PO-2026-00012' && messy.gstin.value === '27AAPFU0939F1ZV' && messy.documentDate.value === null && messy.documentDate.confidence === 'low' && messy.currency.value === null, messy);
        check('ocr: Hindi and Marathi text is kept exactly', messy.vendorName.value === 'श्री गणेश मेडिकल्स' && messy.lineItems[0].name.value === 'Surgical gloves (हातमोजे)');
        check('ocr: a line that adds up keeps its confidence; one that does not is marked to check', messy.lineItems.length === 2 && messy.lineItems[0].amount.confidence === 'high' && messy.lineItems[0].hsn.value === '4015' && messy.lineItems[1].amount.confidence === 'low' && messy.lineItems[1].taxPercent.value === null);
        check('ocr: totals that do not add up are marked to check', messy.grandTotal.value === 1000 && messy.grandTotal.confidence === 'low' && messy.subtotal.confidence === 'low');
        const junk = sanitiseOcr('not json at all');
        check('ocr: a malformed answer still gives a well-formed, empty result', junk.documentType.value === 'OTHER' && junk.documentType.confidence === 'low' && junk.lineItems.length === 0 && junk.grandTotal.value === null && Array.isArray(junk.referenceIds));

        let ocrAnswer: unknown = {};
        let ocrCalls = 0;
        let ocrFails = false;
        let ocrOn = true;
        setOcrClient({ isConfigured: () => ocrOn, read: async () => { ocrCalls += 1; if (ocrFails) throw new Error('ocr_500'); return ocrAnswer; } });
        ocrAnswer = { documentType: { value: 'INVOICE', confidence: 'high' }, documentNumber: { value: 'TN-77', confidence: 'high' }, referenceIds: [], lineItems: [{ name: { value: 'Gloves', confidence: 'high' }, quantity: { value: '2', confidence: 'high' }, rate: { value: '100', confidence: 'medium' }, taxPercent: { value: '18', confidence: 'high' }, amount: { value: '236', confidence: 'high' } }], subtotal: { value: '200', confidence: 'high' }, tax: { value: '36', confidence: 'high' }, grandTotal: { value: '236', confidence: 'high' } };
        const filesBeforeScan = fake.files.size;
        const scanned = await send('/ocr/scan', t.vendor1, pdfBytes, 'application/pdf', 'invoice.pdf');
        check('ocr: a scanned upload returns its fields with a confidence each, and nothing is stored', scanned.status === 200 && scanned.body.documentNumber?.value === 'TN-77' && scanned.body.lineItems?.[0]?.rate?.value === 100 && scanned.body.lineItems[0].rate.confidence === 'medium' && scanned.body.grandTotal?.value === 236 && fake.files.size === filesBeforeScan, scanned.body);
        check('ocr: only PDFs and images are read, and only by signed-in people', (await send('/ocr/scan', t.vendor1, Buffer.from('hello'), 'text/plain', 'a.txt')).status === 422 && (await fetch(`${base}/ocr/scan`, { method: 'POST', body: pdfBytes })).status === 401);
        ocrFails = true;
        const failedScan = await send('/ocr/scan', t.finance, pdfBytes, 'application/pdf', 'invoice.pdf');
        check('ocr: a failed read says to fill the form by hand', failedScan.status === 502 && /by hand/.test(failedScan.body.message ?? ''), failedScan.body);
        ocrFails = false;
        ocrOn = false;
        check('ocr: without Gemini set up, the scan says so', (await send('/ocr/scan', t.finance, pdfBytes, 'application/pdf', 'invoice.pdf')).status === 503);
        ocrOn = true;

        // An emailed document whose subject and file name say nothing: OCR reads it, and sets it only when sure
        const ocrFlow = await acceptedPo('OCR capture gauze', 'GOODS', 1, 40);
        const ocrVendorEmail = (await Vendor.findById(ocrFlow.po.vendor))!.email;
        ocrAnswer = { documentType: { value: 'INVOICE', confidence: 'high' }, referenceIds: [{ value: ocrFlow.po.poNumber.replace(/0/g, 'O'), confidence: 'high' }], grandTotal: { value: '40', confidence: 'high' } };
        const calls0 = ocrCalls;
        const scanMail = deliver({ from: `Vendor <${ocrVendorEmail}>`, subject: 'Documents', body: 'Please see attached.', verified: true, attachments: [{ filename: 'scan0001.pdf', mimeType: 'application/pdf', size: 4096 }] });
        await sync();
        const scanSaved = await saved(scanMail);
        check('ocr mail: the attachment is read and the invoice is attached to the PO it quotes', scanSaved?.document?.type === 'INVOICE' && scanSaved.document.via === 'ocr' && String(scanSaved.document.purchaseOrder) === String(ocrFlow.po._id) && scanSaved.category === 'INVOICE' && ocrCalls > calls0 && scanSaved.ocr?.filename === 'scan0001.pdf', { document: scanSaved?.document, category: scanSaved?.category, ocr: scanSaved?.ocr });
        check('ocr mail: the Mailbox shows it was set via OCR', (await call('GET', `/mail/${scanSaved!._id}`, t.procurement)).body.document?.via === 'ocr');
        ocrAnswer = { documentType: { value: 'INVOICE', confidence: 'medium' }, referenceIds: [{ value: ocrFlow.po.poNumber, confidence: 'medium' }] };
        const unsure = deliver({ from: `Vendor <${ocrVendorEmail}>`, subject: 'Scan', body: 'Attached.', verified: true, attachments: [{ filename: 'scan0002.pdf', mimeType: 'application/pdf', size: 4096 }] });
        await sync();
        const unsureSaved = await saved(unsure);
        const unsureView = (await call('GET', `/mail/${unsureSaved!._id}`, t.procurement)).body;
        check('ocr mail: when OCR is not sure, nothing is set and what it read is shown for review', !unsureSaved?.document && unsureSaved?.ocr?.confidence === 'medium' && unsureView.ocr?.referenceIds?.[0] === ocrFlow.po.poNumber && unsureView.document === null, unsureView.ocr);
        const before = ocrCalls;
        await sync();
        check('ocr mail: an email is read once only', ocrCalls === before);
        ocrAnswer = { documentType: { value: 'INVOICE', confidence: 'high' }, referenceIds: [{ value: ocrFlow.po.poNumber, confidence: 'high' }], grandTotal: { value: String((await PurchaseOrder.findById(ocrFlow.po._id))!.grandTotal), confidence: 'high' } };
        const words = deliver({ from: `Vendor <${ocrVendorEmail}>`, subject: `Invoice for ${ocrFlow.po.poNumber}`, body: 'Attached.', verified: true, attachments: [{ filename: 'inv.pdf', mimeType: 'application/pdf', size: 4096 }] });
        const callsBeforeWords = ocrCalls;
        await sync();
        check('ocr mail: when the subject already says it, OCR is not needed to place it, only read once to check it', (await saved(words))?.document?.type === 'INVOICE' && !(await saved(words))?.document?.via && ocrCalls === callsBeforeWords + 1 && !!(await saved(words))?.ocr);
        const ocrCard = (await call('GET', `/requisitions/${ocrFlow.pr._id}/journey`, t.procurement)).body.steps.find((st: any) => st.label === 'Invoice');
        check('ocr mail: an invoice whose vendor name could not be read is not accepted on its own, and says why', ocrCard?.state === 'current' && ocrCard.status === 'Invoice received via email · awaiting review' && ocrCard.invoiceEmailNote === 'Not matched — please review on your own: the vendor name could not be read', ocrCard);
        // Phase 95: failed reads are retried (three in all), the right file is read, big files are noted, and the backfill keeps to time
        const { backfillInvoiceOcr, resetOcrRateLimit } = await import('../src/services/mailWorkflow.service');
        const backfill = (limit: number, ms: number) => {
          resetOcrRateLimit();
          return backfillInvoiceOcr({ limit, deadline: Date.now() + ms });
        };
        const invoiceMail = async (po: any, attachments: { filename: string; mimeType: string; size: number }[]) => {
          ocrOn = false;
          const id = deliver({ from: `Vendor <${ocrVendorEmail}>`, subject: `Invoice for ${po.poNumber}`, body: 'Attached.', verified: true, attachments });
          await sync();
          ocrOn = true;
          await sleep(15);
          return id;
        };
        const noteFor = async (prId: string) => (await call('GET', `/requisitions/${prId}/journey`, t.procurement)).body.steps.find((st: any) => st.label === 'Invoice')?.invoiceEmailNote ?? '';
        const retryFlow = await acceptedPo('OCR retry swabs', 'GOODS', 1, 30);
        const retryMail = await invoiceMail(retryFlow.po, [{ filename: 'inv-301.pdf', mimeType: 'application/pdf', size: 4096 }]);
        check('ocr retry: an invoice filed while OCR is off waits, unread', (await saved(retryMail))?.document?.type === 'INVOICE' && !(await saved(retryMail))?.ocrAt);
        ocrFails = true;
        await backfill(5, 20_000);
        const failedOnce = await saved(retryMail);
        check('ocr retry: a failed read is released for another try, with its reason', failedOnce?.ocrAttempts === 1 && failedOnce.ocrError === 'ocr_failed' && !failedOnce.ocrAt, { attempts: failedOnce?.ocrAttempts, error: failedOnce?.ocrError, at: failedOnce?.ocrAt });
        check('ocr retry: the card says why, and that it will try again', /^Needs review: the invoice could not be read, trying again$/.test(await noteFor(retryFlow.pr._id)), await noteFor(retryFlow.pr._id));
        await backfill(5, 20_000);
        await backfill(5, 20_000);
        const callsAfterThree = ocrCalls;
        await backfill(5, 20_000);
        const failedThrice = await saved(retryMail);
        check('ocr retry: after three failed reads it stops trying', failedThrice?.ocrAttempts === 3 && !!failedThrice.ocrAt && ocrCalls === callsAfterThree, { attempts: failedThrice?.ocrAttempts });
        check('ocr retry: the card gives the reason, without "trying again"', (await noteFor(retryFlow.pr._id)) === 'Needs review: the invoice could not be read', await noteFor(retryFlow.pr._id));
        ocrFails = false;

        const bigFlow = await acceptedPo('OCR big scan', 'GOODS', 1, 30);
        const bigMail = await invoiceMail(bigFlow.po, [{ filename: 'invoice-scan.pdf', mimeType: 'application/pdf', size: 5 * 1024 * 1024 }]);
        const callsBeforeBig = ocrCalls;
        await backfill(5, 20_000);
        const bigSaved = await saved(bigMail);
        check('ocr size: a file over 4 MB is not read, only noted', bigSaved?.ocrError === 'too_large' && !!bigSaved.ocrAt && !bigSaved.ocr && ocrCalls === callsBeforeBig, { error: bigSaved?.ocrError });
        check('ocr size: the card says "Needs review: file too large"', (await noteFor(bigFlow.pr._id)) === 'Needs review: file too large to read (over 4 MB)', await noteFor(bigFlow.pr._id));

        const named = await invoiceMail(ocrFlow.po, [{ filename: 'cover-letter.pdf', mimeType: 'application/pdf', size: 9000 }, { filename: 'Invoice_77.pdf', mimeType: 'application/pdf', size: 2000 }, { filename: 'huge.pdf', mimeType: 'application/pdf', size: 5 * 1024 * 1024 }]);
        const unnamed = await invoiceMail(ocrFlow.po, [{ filename: 'a.pdf', mimeType: 'application/pdf', size: 1000 }, { filename: 'b.png', mimeType: 'image/png', size: 3000 }]);
        await backfill(5, 20_000);
        check('ocr choice: the file named as an invoice is read, not the cover letter', (await saved(named))?.ocr?.filename === 'Invoice_77.pdf', (await saved(named))?.ocr);
        check('ocr choice: otherwise the largest readable file under 4 MB', (await saved(unnamed))?.ocr?.filename === 'b.png', (await saved(unnamed))?.ocr);

        // Time-safe backfill: newest first, a few at a time, and never starting a read that would not fit
        await EmailMessage.updateMany({ direction: 'IN', 'document.type': 'INVOICE', ocrAt: { $exists: false } }, { $set: { ocrAt: new Date() } });
        const oldest = await invoiceMail(ocrFlow.po, [{ filename: 'inv-a.pdf', mimeType: 'application/pdf', size: 1000 }]);
        const middle = await invoiceMail(ocrFlow.po, [{ filename: 'inv-b.pdf', mimeType: 'application/pdf', size: 1000 }]);
        const newest = await invoiceMail(ocrFlow.po, [{ filename: 'inv-c.pdf', mimeType: 'application/pdf', size: 1000 }]);
        const callsBeforeShort = ocrCalls;
        check('ocr backfill: with too little time left no read is started', (await backfill(5, 3000)) === 0 && ocrCalls === callsBeforeShort);
        await backfill(2, 20_000);
        check('ocr backfill: at most the batch size, newest first', !!(await saved(newest))?.ocr && !!(await saved(middle))?.ocr && !(await saved(oldest))?.ocr && ocrCalls === callsBeforeShort + 2);
        const syncCalls = ocrCalls;
        resetOcrRateLimit();
        await sync();
        check('ocr backfill: the regular sync reads what is left', !!(await saved(oldest))?.ocr && ocrCalls === syncCalls + 1);
        // Phase 97: a clean OCR match is accepted on its own; anything else waits for the buyer, saying what did not match
        const cleanAnswer = (po: any, total: number, number: string, confidence = 'high') => ({
          documentType: { value: 'INVOICE', confidence },
          documentNumber: { value: number, confidence: 'high' },
          referenceIds: [{ value: po.poNumber, confidence: 'high' }],
          vendorName: { value: 'TechNova Systems Pvt. Ltd.', confidence: 'high' },
          grandTotal: { value: String(total), confidence: 'high' },
        });
        const cardInvoiceStep = async (prId: string, who = 'procurement') => (await call('GET', `/requisitions/${prId}/journey`, t[who])).body;
        const cleanFlow = await acceptedPo('Auto accept masks', 'GOODS', 2, 20);
        const cleanTotal = (await PurchaseOrder.findById(cleanFlow.po._id))!.grandTotal;
        const cleanMail = await invoiceMail(cleanFlow.po, [{ filename: 'inv-auto-1.pdf', mimeType: 'application/pdf', size: 2000 }]);
        ocrAnswer = cleanAnswer(cleanFlow.po, cleanTotal, 'AUTO-1');
        await backfill(5, 20_000);
        const autoSaved = await saved(cleanMail);
        const autoInvoice = await Invoice.findOne({ purchaseOrder: cleanFlow.po._id });
        check('auto-accept: a clean OCR match creates the portal invoice on its own, linked to the email', !!autoInvoice && autoInvoice.invoiceNumber === 'AUTO-1' && String(autoInvoice.sourceEmail) === String(autoSaved?._id) && autoSaved?.invoiceReview?.decision === 'ACCEPTED' && autoSaved.invoiceReview.auto === true, { invoice: autoInvoice?.invoiceNumber, review: autoSaved?.invoiceReview });
        check('auto-accept: it bills what was left on the PO and runs the 3-way match', autoInvoice?.items.length === 1 && autoInvoice.items[0].quantity === 2 && !!autoInvoice.status, autoInvoice?.status);
        const cleanCard = await cardInvoiceStep(cleanFlow.pr._id);
        const cleanStep = cleanCard.steps.find((st: any) => st.label === 'Invoice');
        check('auto-accept: the Invoice step completes, and the buyer has nothing to do', cleanStep?.state === 'done' && !!cleanStep.reviewed && cleanCard.actionLabel !== 'Review emailed invoice', cleanStep);

        const offFlow = await acceptedPo('Auto accept mismatch', 'GOODS', 1, 20);
        const offMail = await invoiceMail(offFlow.po, [{ filename: 'inv-off.pdf', mimeType: 'application/pdf', size: 2000 }]);
        ocrAnswer = cleanAnswer(offFlow.po, 999, 'OFF-1');
        await backfill(5, 20_000);
        const offCard = await cardInvoiceStep(offFlow.pr._id);
        const offStep = offCard.steps.find((st: any) => st.label === 'Invoice');
        check('manual review: a total mismatch is not accepted, and the buyer is asked to review it', !(await Invoice.exists({ purchaseOrder: offFlow.po._id })) && offStep?.state === 'current' && offCard.actionLabel === 'Review emailed invoice' && offCard.yourAction === true, { step: offStep, action: offCard.actionLabel });
        check('manual review: the card says what did not match', /^Not matched — please review on your own: total /.test(offStep?.invoiceEmailNote ?? ''), offStep?.invoiceEmailNote);
        const offPanel = (await call('GET', `/mail/documents?po=${offFlow.po._id}`, t.procurement)).body.INVOICE[0];
        check('manual review: the review panel shows it at the top', /^Not matched — please review on your own/.test(offPanel.autoCheck ?? '') && offPanel.canReview === true, offPanel.autoCheck);
        const offVendor = (await call('GET', '/auth/me', t.vendor1)).body;
        check('manual review: the vendor still sees only that it awaits review', (await (await import('../src/services/journey.service')).trackForRequisition((await PurchaseRequisition.findById(offFlow.pr._id))!, { ...offVendor, id: offVendor._id, vendor: vendor1 })).steps.find((st) => st.label === 'Invoice')?.status === 'Invoice sent via email · awaiting review');

        const dupFlow = await acceptedPo('Auto accept duplicate', 'GOODS', 1, 20);
        const dupMail = await invoiceMail(dupFlow.po, [{ filename: 'inv-dup.pdf', mimeType: 'application/pdf', size: 2000 }]);
        ocrAnswer = cleanAnswer(dupFlow.po, (await PurchaseOrder.findById(dupFlow.po._id))!.grandTotal, 'AUTO-1');
        await backfill(5, 20_000);
        check('manual review: a duplicate vendor + invoice number is not accepted on its own', !(await Invoice.exists({ purchaseOrder: dupFlow.po._id })) && /already in the portal/.test((await saved(dupMail))?.invoiceAutoCheck ?? ''), (await saved(dupMail))?.invoiceAutoCheck);

        const unsureFlow = await acceptedPo('Auto accept unsure', 'GOODS', 1, 20);
        const unsureMail = await invoiceMail(unsureFlow.po, [{ filename: 'inv-unsure.pdf', mimeType: 'application/pdf', size: 2000 }]);
        ocrAnswer = cleanAnswer(unsureFlow.po, (await PurchaseOrder.findById(unsureFlow.po._id))!.grandTotal, 'UNSURE-1', 'medium');
        await backfill(5, 20_000);
        check('manual review: OCR that is not sure is not accepted on its own', !(await Invoice.exists({ purchaseOrder: unsureFlow.po._id })) && /not sure/.test((await saved(unsureMail))?.invoiceAutoCheck ?? ''), (await saved(unsureMail))?.invoiceAutoCheck);
        const unsureReview = await call('POST', `/mail/${(await saved(unsureMail))!._id}/invoice-review`, t.procurement, { decision: 'REJECT', reason: 'Unclear scan' });
        check('manual review: the buyer can still reject it as before', unsureReview.status === 200);
        setOcrClient({ isConfigured: () => false, read: async () => ({}) });
      }
      setGeminiClient();
    }

    // Disconnect revokes at Google and clears the saved token
    const off = await call('POST', '/admin/integrations/gmail/disconnect', t.admin);
    const leftover = await IntegrationSettings.findOne({ key: 'default' }).select('+gmailRefreshTokenEncrypted');
    check('settings: disconnect clears the connection', off.status === 200 && off.body.gmail.connected === false && !leftover?.gmailRefreshTokenEncrypted && !leftover?.gmailEmail, off.body);
    check('settings: disconnect revokes the token at Google', fake.calls.revoked.includes('fake-refresh-token-gmail-c2'), fake.calls.revoked);
    check('settings: an unknown integration is a 404', (await call('POST', '/admin/integrations/slack/disconnect', t.admin)).status === 404);

    // Known addresses
    const vendorLink = { label: 'TechNova', category: 'VENDOR', email: '  Sales@TechNova.test ', vendor: vendor1Id, notes: ' main contact ', active: true };
    const saved = await call('PUT', '/admin/settings/known-addresses', t.admin, { addresses: [{ label: 'Ops office', category: 'INTERNAL', email: 'ops@hospital.test' }, vendorLink] });
    check('settings: addresses save, trimmed and lowercased, vendor linked', saved.status === 200 && saved.body.knownAddresses[1].email === 'sales@technova.test' && saved.body.knownAddresses[1].vendor === vendor1Id && saved.body.knownAddresses[1].notes === 'main contact' && saved.body.knownAddresses[0].active === true, saved.body);
    check('settings: saved addresses come back with the status', (await status()).knownAddresses.length === 2);
    check('settings: a duplicate email is refused', (await call('PUT', '/admin/settings/known-addresses', t.admin, { addresses: [{ label: 'A', category: 'EXTERNAL', email: 'x@y.test' }, { label: 'B', category: 'EXTERNAL', email: 'X@y.test' }] })).status === 422);
    check('settings: an invalid email is refused', (await call('PUT', '/admin/settings/known-addresses', t.admin, { addresses: [{ label: 'A', category: 'EXTERNAL', email: 'not-an-email' }] })).status === 422);
    check('settings: only a Vendor address can link a vendor', (await call('PUT', '/admin/settings/known-addresses', t.admin, { addresses: [{ ...vendorLink, category: 'EXTERNAL' }] })).status === 422);
    check('settings: a linked vendor must exist', (await call('PUT', '/admin/settings/known-addresses', t.admin, { addresses: [{ ...vendorLink, vendor: '0'.repeat(24) }] })).status === 422);
    check('settings: a failed save keeps the old list', (await status()).knownAddresses.length === 2);
    check('settings: connect and address saves are audited', (await AuditLog.countDocuments({ action: { $in: ['integrations.gmail.connect', 'integrations.gmail.callback', 'integrations.drive.callback', 'settings.known-addresses.saved'] } })) >= 4);
    setGoogleGateway();
  }

  // ---- More than one Admin: only Store, Finance and Auditor stay single ---------------------------------
  {
    const { ensureUserIndexes } = await import('../src/seed/migrate');
    const users = mongoose.connection.collection('users');
    const masterIndex = async () => (await users.indexes()).find((i) => i.name === 'single_master_account');
    const covers = (spec: { partialFilterExpression?: unknown } | undefined, role: string) => JSON.stringify(spec?.partialFilterExpression ?? {}).includes(role);

    check('master index covers Auditor, Finance and Store but not Admin', covers(await masterIndex(), 'AUDITOR') && covers(await masterIndex(), 'FINANCE') && covers(await masterIndex(), 'STORE') && !covers(await masterIndex(), 'ADMIN'));
    // An index left from when Admin was single is rebuilt without it
    await users.dropIndex('single_master_account');
    await users.createIndex({ role: 1 }, { unique: true, name: 'single_master_account', partialFilterExpression: { role: { $in: ['ADMIN', 'AUDITOR', 'FINANCE', 'STORE'] } } });
    check('the old index covered Admin', covers(await masterIndex(), 'ADMIN'));
    await ensureUserIndexes();
    check('the start-up step replaces the old index', !covers(await masterIndex(), 'ADMIN') && covers(await masterIndex(), 'STORE'));
    await ensureUserIndexes();
    check('and is safe to run again', !covers(await masterIndex(), 'ADMIN'));

    const second = await call('POST', '/admin/users', t.admin, { name: 'Second Admin', email: 'second.admin@company.test', password: PASSWORD, role: 'ADMIN', doaLimit: Number.MAX_SAFE_INTEGER });
    check('an Admin can create a second Admin', second.status === 201 && second.body.role === 'ADMIN', second.body);
    check('the second Admin signs in', (await call('POST', '/auth/login', undefined, { email: 'second.admin@company.test', password: PASSWORD })).status === 200);
    const admins = (await call('GET', '/admin/users?role=ADMIN', t.admin)).body as { email: string; isActive: boolean }[];
    check('the first Admin is untouched and both are active', admins.some((u) => u.email === 'admin@p2p.local' && u.isActive) && admins.some((u) => u.email === 'second.admin@company.test' && u.isActive), admins);
    check('Admin self sign-up stays closed once an Admin exists', (await call('POST', '/auth/register-internal', undefined, { role: 'ADMIN', name: 'Intruder', email: 'intruder@company.test', password: PASSWORD })).status === 409);
    check('sign-up still shows Admin as taken', (await call('GET', '/auth/signup-options')).body.claimedRoles.includes('ADMIN'));
    const another = await call('POST', '/admin/users', t.admin, { name: 'Another Auditor', email: 'another.auditor@company.test', password: PASSWORD, role: 'AUDITOR', doaLimit: 0 });
    check('a second Auditor is still refused', another.status >= 400 && another.status < 500, another);
  }

  // ---- Single Master Account Policy counts only active users; Admin can remove users ------------------
  {
    const indexFilter = async (name: string) => JSON.stringify((await mongoose.connection.collection('users').indexes()).find((i) => i.name === name)?.partialFilterExpression ?? {});
    check('the single-account indexes leave out deactivated (retired) users', (await indexFilter('single_master_account')).includes('retired') && (await indexFilter('single_hod_per_department')).includes('retired'));
    const hod = (await User.findOne({ email: 'hod.it@p2p.local' }))!;
    check('a second active HOD for IT is still refused', (await call('POST', '/admin/users', t.admin, { name: 'New IT HOD', email: 'new.hod.it@company.test', password: PASSWORD, role: 'HOD', department: it._id, doaLimit: 0 })).status === 409);
    await call('PATCH', `/admin/users/${hod._id}`, t.admin, { isActive: false });
    const newHod = await call('POST', '/admin/users', t.admin, { name: 'New IT HOD', email: 'new.hod.it@company.test', password: PASSWORD, role: 'HOD', department: it._id, doaLimit: 0 });
    check('once the HOD is deactivated, Admin can create a new HOD for the department', newHod.status === 201, newHod.body);
    check('sign-up still shows the department as having an HOD', (await call('GET', '/auth/signup-options')).body.departments.find((d: { _id: string }) => d._id === it._id)?.hodClaimed === true);
    const back = await call('PATCH', `/admin/users/${hod._id}`, t.admin, { isActive: true });
    check('the old HOD cannot be reactivated while the new one is active', back.status === 409 && /Single Master/.test(back.body.message), back.body);

    const store = (await User.findOne({ role: 'STORE', isActive: true }))!;
    await call('PATCH', `/admin/users/${store._id}`, t.admin, { isActive: false });
    check('a deactivated Store account frees the role on sign-up', !(await call('GET', '/auth/signup-options')).body.claimedRoles.includes('STORE') && (await User.findById(store._id))?.retired === true);
    const pending = await call('POST', '/auth/register-internal', undefined, { role: 'AUDITOR', name: 'Pending Auditor', email: 'pending.auditor@company.test', password: PASSWORD });
    check('a role held by an active account stays taken on sign-up', pending.status === 409);
    const newStore = await call('POST', '/admin/users', t.admin, { name: 'New Store', email: 'new.store@company.test', password: PASSWORD, role: 'STORE', doaLimit: 0 });
    check('and Admin can create a new Store account', newStore.status === 201, newStore.body);

    const adminId = (await call('GET', '/auth/me', t.admin)).body._id;
    check('an Admin cannot remove their own account', (await call('DELETE', `/admin/users/${adminId}`, t.admin)).status === 422);
    check('only an Admin can remove users', (await call('DELETE', `/admin/users/${newStore.body._id}`, t.procurement)).status === 403);
    const removed = await call('DELETE', `/admin/users/${newStore.body._id}`, t.admin);
    check('Admin removes a user, who disappears from the Users table', removed.status === 200 && !((await call('GET', '/admin/users', t.admin)).body as { _id: string }[]).some((u) => u._id === newStore.body._id));
    check('a removed user cannot sign in', (await call('POST', '/auth/login', undefined, { email: 'new.store@company.test', password: PASSWORD })).status === 401);
    const again = await call('POST', '/admin/users', t.admin, { name: 'Another Store', email: 'new.store@company.test', password: PASSWORD, role: 'STORE', doaLimit: 0 });
    check('the slot and the email are free again', again.status === 201, again.body);
    check('removing an unknown user is a 404', (await call('DELETE', `/admin/users/${'0'.repeat(24)}`, t.admin)).status === 404);
    await call('DELETE', `/admin/users/${newHod.body._id}`, t.admin);
    check('removing an HOD clears the department\u2019s HOD', !(await mongoose.connection.collection('departments').findOne({ hod: new mongoose.Types.ObjectId(newHod.body._id) })));
  }

  // ---- Database outage -------------------------------------------------------------------
  const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await condition()) return true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  };
  const credentials = { email: 'admin@p2p.local', password: PASSWORD };

  await mongo.stop({ doCleanup: false });
  check('API notices the database has gone', await waitFor(async () => (await call('GET', '/health')).status === 503, 20_000));
  const startedAt = Date.now();
  const downOptions = await call('GET', '/auth/signup-options');
  const downLogin = await call('POST', '/auth/login', undefined, credentials);
  check('signup options answers 503 during an outage', downOptions.status === 503 && /temporarily unavailable/.test(downOptions.body.message), downOptions);
  check('login answers 503 during an outage', downLogin.status === 503 && /temporarily unavailable/.test(downLogin.body.message), downLogin);
  check('outage responses are immediate', Date.now() - startedAt < 1000, Date.now() - startedAt);
  check('existing session gets 503, not 401', (await call('GET', '/auth/me', t.admin)).status === 503);

  await mongo.start(true);
  check('API reconnects by itself', await waitFor(async () => (await call('GET', '/health')).status === 200, 60_000));
  check('login works after reconnecting', (await call('POST', '/auth/login', undefined, credentials)).status === 200);
  check('data survives the outage', (await call('GET', '/auth/signup-options')).body.claimedRoles.includes('ADMIN'));

  // ---- Resetting transactions (last: it clears what every test above made) ----------------------
  {
    const { resetTransactions } = await import('../src/services/dataReset.service');
    const { PurchaseRequisition } = await import('../src/models/PurchaseRequisition');
    const { EmailMessage } = await import('../src/models/EmailMessage');
    const { Vendor } = await import('../src/models/Vendor');
    const { Counter } = await import('../src/models/Counter');
    const { Department } = await import('../src/models/Department');
    const { Bid } = await import('../src/models/Bid');
    const before = { users: await User.countDocuments(), vendors: await Vendor.countDocuments(), prs: await PurchaseRequisition.countDocuments(), allocated: (await Department.find()).map((d) => d.budget.allocated).join() };
    const dryReset = await resetTransactions({ apply: false });
    check('reset: the dry run counts the transactions and deletes nothing', dryReset.counts.find((c) => c.label === 'Purchase requisitions')?.count === before.prs && before.prs > 0 && (await PurchaseRequisition.countDocuments()) === before.prs && dryReset.counters.some((c) => c.startsWith('PR-')), dryReset);
    const appliedReset = await resetTransactions({ apply: true });
    check('reset: --apply removes every transaction', appliedReset.applied && (await PurchaseRequisition.countDocuments()) === 0 && (await EmailMessage.countDocuments()) === 0 && (await Bid.countDocuments()) === 0);
    check('reset: users, vendors and budget allocations are kept; committed and consumed are cleared', (await User.countDocuments()) === before.users && (await Vendor.countDocuments()) === before.vendors && (await Department.find()).map((d) => d.budget.allocated).join() === before.allocated && (await Department.countDocuments({ $or: [{ 'budget.committed': { $gt: 0 } }, { 'budget.consumed': { $gt: 0 } }] })) === 0);
    check('reset: transaction numbers restart, vendor codes keep counting', !(await Counter.findOne({ _id: { $regex: '^PR-' } })) && !!(await Counter.findOne({ _id: { $regex: '^VEN-' } })));
    const freshPr = await call('POST', '/requisitions', t.requester, { department: it._id, title: 'After reset', priority: 'LOW', items: [{ description: 'Pens', quantity: 1, uom: 'EA', estimatedUnitPrice: 10 }] });
    check('reset: the next PR is number 00001', freshPr.status === 201 && /^PR-\d{4}-00001$/.test(freshPr.body.prNumber), freshPr.body?.prNumber);
  }

  server.close();
  await disconnectDatabase();
  await mongoose.disconnect();
  await mongo.stop();

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
