import type {
  Contact,
  ContactStatement,
  Journal,
  RecurringTemplate,
  TaxRate,
  Transaction,
} from '@nexera/shared';
import supertest from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, createTestPrisma, createWorld, resetDatabase } from './helpers';

const prisma = createTestPrisma();
const api = supertest(createTestApp(prisma));

beforeEach(async () => {
  await resetDatabase(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function setupWorld() {
  return { ...(await createWorld(prisma, api)), api };
}

describe('contacts and transactions (invoices, bills, credit notes, payments)', () => {
  it('manages contacts and blocks deleting a contact referenced by a transaction', async () => {
    const world = await setupWorld();
    const base = `/api/v1/companies/${world.company.id}/transactions`;

    const created = await world.api
      .post(`${base}/contacts`)
      .set(world.auth)
      .send({ kind: 'CUSTOMER', name: 'Al-Ghanim Trading', email: 'ap@alghanim.test' });
    expect(created.status).toBe(201);
    const contactId = (created.body as Contact).id;

    const updated = await world.api
      .put(`${base}/contacts/${contactId}`)
      .set(world.auth)
      .send({ kind: 'BOTH', name: 'Al-Ghanim Group', phone: '+965 2222 0000' });
    expect(updated.status).toBe(200);
    expect((updated.body as Contact).name).toBe('Al-Ghanim Group');

    // Create a draft invoice referencing this contact.
    const invoiceRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'SALES_INVOICE',
        date: '2026-04-10',
        contactId,
        counterAccountId: world.account('1260'),
        post: false,
        lines: [{ accountId: world.account('4110'), description: 'Catering', amount: '125.500' }],
      });
    expect(invoiceRes.status).toBe(201);
    const invoice = invoiceRes.body as Transaction;
    expect(invoice.status).toBe('DRAFT');

    // Deleting the contact while referenced is blocked.
    const blocked = await world.api.delete(`${base}/contacts/${contactId}`).set(world.auth);
    expect(blocked.status).toBe(422);
    expect(JSON.stringify(blocked.body)).toContain('CONTACT_IN_USE');

    // Delete the draft invoice, then deleting the contact succeeds.
    const delDraft = await world.api.delete(`${base}/${invoice.id}`).set(world.auth);
    expect(delDraft.status).toBe(204);

    const delContact = await world.api.delete(`${base}/contacts/${contactId}`).set(world.auth);
    expect(delContact.status).toBe(204);
  });

  it('posts a sales invoice, settles it with a customer payment, and handles voiding', async () => {
    const world = await setupWorld();
    const base = `/api/v1/companies/${world.company.id}/transactions`;

    const customer = (
      await world.api
        .post(`${base}/contacts`)
        .set(world.auth)
        .send({ kind: 'CUSTOMER', name: 'Reval Real Estate' })
    ).body as Contact;

    const invRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'SALES_INVOICE',
        date: '2026-05-01',
        dueDate: '2026-05-31',
        contactId: customer.id,
        counterAccountId: world.account('1260'),
        lines: [
          {
            accountId: world.account('4110'),
            branchId: world.branch.id,
            description: 'Monthly catering',
            amount: '500',
          },
        ],
      });
    expect(invRes.status).toBe(201);
    const inv = invRes.body as Transaction;
    expect(inv.status).toBe('POSTED');
    expect(inv.number).toBe('INV-0001');
    expect(inv.totalAmount).toBe('500.000');
    expect(inv.balanceDue).toBe('500.000');
    expect(inv.journalEntryId).toBeTruthy();

    // Verify underlying double-entry journal: DR 1260, CR 4110.
    const journalRes = await world.api
      .get(`/api/v1/companies/${world.company.id}/journals/${inv.journalEntryId!}`)
      .set(world.auth);
    expect(journalRes.status).toBe(200);
    const journal = journalRes.body as Journal;
    expect(journal.status).toBe('POSTED');
    expect(journal.lines[0]!.debit).toBe('500.000');
    expect(journal.lines[1]!.credit).toBe('500.000');

    // Overpayment is rejected.
    const overpay = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'CUSTOMER_PAYMENT',
        date: '2026-05-05',
        contactId: customer.id,
        counterAccountId: world.account('1130'),
        appliedToId: inv.id,
        lines: [{ accountId: world.account('1260'), amount: '600' }],
      });
    expect(overpay.status).toBe(422);
    expect(JSON.stringify(overpay.body)).toContain('PAYMENT_EXCEEDS_BALANCE');

    // Exact payment settles the invoice.
    const paymentRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'CUSTOMER_PAYMENT',
        date: '2026-05-05',
        contactId: customer.id,
        counterAccountId: world.account('1130'),
        appliedToId: inv.id,
        lines: [{ accountId: world.account('1260'), amount: '500' }],
      });
    expect(paymentRes.status).toBe(201);
    const payment = paymentRes.body as Transaction;
    expect(payment.status).toBe('PAID');

    const settled = (await world.api.get(`${base}/${inv.id}`).set(world.auth)).body as Transaction;
    expect(settled.status).toBe('PAID');
    expect(settled.balanceDue).toBe('0.000');

    // Voiding the invoice while a payment is applied is blocked.
    const blockedVoid = await world.api.post(`${base}/${inv.id}/void`).set(world.auth);
    expect(blockedVoid.status).toBe(422);
    expect(JSON.stringify(blockedVoid.body)).toContain('TRANSACTION_HAS_APPLICATIONS');

    // Voiding the payment reopens the invoice.
    const voidPay = await world.api.post(`${base}/${payment.id}/void`).set(world.auth);
    expect(voidPay.status).toBe(200);
    expect((voidPay.body as Transaction).status).toBe('VOID');

    const reopened = (await world.api.get(`${base}/${inv.id}`).set(world.auth)).body as Transaction;
    expect(reopened.status).toBe('POSTED');
    expect(reopened.balanceDue).toBe('500.000');
  });

  it('posts a supplier bill and applies a supplier credit note + partial payment', async () => {
    const world = await setupWorld();
    const base = `/api/v1/companies/${world.company.id}/transactions`;

    const supplier = (
      await world.api
        .post(`${base}/contacts`)
        .set(world.auth)
        .send({ kind: 'SUPPLIER', name: 'Kuwait Flour Mills' })
    ).body as Contact;

    const billRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'SUPPLIER_BILL',
        date: '2026-06-01',
        contactId: supplier.id,
        counterAccountId: world.account('2110'),
        lines: [{ accountId: world.account('5110'), description: 'Flour', amount: '300' }],
      });
    expect(billRes.status).toBe(201);
    const bill = billRes.body as Transaction;
    expect(bill.status).toBe('POSTED');

    const creditNote = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'SUPPLIER_CREDIT_NOTE',
        date: '2026-06-03',
        contactId: supplier.id,
        counterAccountId: world.account('2110'),
        appliedToId: bill.id,
        lines: [{ accountId: world.account('5110'), description: 'Damaged bags', amount: '50' }],
      });
    expect(creditNote.status).toBe(201);

    const afterCredit = (await world.api.get(`${base}/${bill.id}`).set(world.auth))
      .body as Transaction;
    expect(afterCredit.status).toBe('POSTED');
    expect(afterCredit.balanceDue).toBe('250.000');

    const pay = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'SUPPLIER_PAYMENT',
        date: '2026-06-10',
        contactId: supplier.id,
        counterAccountId: world.account('1130'),
        appliedToId: bill.id,
        lines: [{ accountId: world.account('2110'), amount: '250' }],
      });
    expect(pay.status).toBe(201);

    const paidBill = (await world.api.get(`${base}/${bill.id}`).set(world.auth))
      .body as Transaction;
    expect(paidBill.status).toBe('PAID');
    expect(paidBill.balanceDue).toBe('0.000');
  });

  it('creates non-posting estimates and purchase orders and converts them to invoices and bills', async () => {
    const world = await setupWorld();
    const base = `/api/v1/companies/${world.company.id}/transactions`;

    const customer = (
      await world.api
        .post(`${base}/contacts`)
        .set(world.auth)
        .send({ kind: 'CUSTOMER', name: 'Gulf Events' })
    ).body as Contact;

    const estRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'ESTIMATE',
        date: '2026-07-01',
        dueDate: '2026-07-15',
        contactId: customer.id,
        counterAccountId: world.account('1260'),
        lines: [{ accountId: world.account('4110'), description: 'Banquet quote', amount: '400' }],
      });
    expect(estRes.status).toBe(201);
    const est = estRes.body as Transaction;
    expect(est.status).toBe('POSTED');
    expect(est.number).toBe('EST-0001');
    expect(est.journalEntryId).toBeNull();
    expect(est.balanceDue).toBe('0.000');

    // Convert estimate to a posted sales invoice.
    const convertedRes = await world.api
      .post(`${base}/${est.id}/convert`)
      .set(world.auth)
      .send({ date: '2026-07-05', post: true });
    expect(convertedRes.status).toBe(201);
    const invoice = convertedRes.body as Transaction;
    expect(invoice.type).toBe('SALES_INVOICE');
    expect(invoice.status).toBe('POSTED');
    expect(invoice.convertedFromId).toBe(est.id);
    expect(invoice.totalAmount).toBe('400.000');
    expect(invoice.journalEntryId).toBeTruthy();

    // Source estimate is now CONVERTED and cannot be converted twice.
    const estAfter = (await world.api.get(`${base}/${est.id}`).set(world.auth)).body as Transaction;
    expect(estAfter.status).toBe('CONVERTED');
    const secondConvert = await world.api
      .post(`${base}/${est.id}/convert`)
      .set(world.auth)
      .send({ date: '2026-07-06' });
    expect(secondConvert.status).toBe(422);

    // Purchase order -> supplier bill.
    const poRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'PURCHASE_ORDER',
        date: '2026-07-02',
        counterAccountId: world.account('2110'),
        lines: [{ accountId: world.account('5110'), description: 'Packaging', amount: '150' }],
      });
    expect(poRes.status).toBe(201);
    const po = poRes.body as Transaction;
    expect(po.journalEntryId).toBeNull();

    const billRes = await world.api
      .post(`${base}/${po.id}/convert`)
      .set(world.auth)
      .send({ date: '2026-07-10', post: true });
    expect(billRes.status).toBe(201);
    const bill = billRes.body as Transaction;
    expect(bill.type).toBe('SUPPLIER_BILL');
    expect(bill.status).toBe('POSTED');
    expect(bill.convertedFromId).toBe(po.id);
  });

  it('applies sales tax / VAT rates on lines and posts balanced tax journal entries', async () => {
    const world = await setupWorld();
    const base = `/api/v1/companies/${world.company.id}/transactions`;

    const taxRes = await world.api
      .post(`${base}/tax-rates`)
      .set(world.auth)
      .send({ name: 'VAT 5%', rate: 5, accountId: world.account('2110') });
    expect(taxRes.status).toBe(201);
    const taxRate = taxRes.body as TaxRate;
    expect(taxRate.rate).toBe('5');

    const invRes = await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'SALES_INVOICE',
        date: '2026-08-01',
        counterAccountId: world.account('1260'),
        lines: [
          {
            accountId: world.account('4110'),
            taxRateId: taxRate.id,
            description: 'Taxable catering',
            amount: '200',
          },
        ],
      });
    expect(invRes.status).toBe(201);
    const inv = invRes.body as Transaction;
    expect(inv.subtotalAmount).toBe('200.000');
    expect(inv.taxAmount).toBe('10.000');
    expect(inv.totalAmount).toBe('210.000');

    const journal = (
      await world.api
        .get(`/api/v1/companies/${world.company.id}/journals/${inv.journalEntryId!}`)
        .set(world.auth)
    ).body as Journal;
    expect(journal.lines).toHaveLength(3);
    expect(journal.lines[0]!.debit).toBe('210.000');
    expect(journal.lines[1]!.credit).toBe('200.000');
    expect(journal.lines[2]!.credit).toBe('10.000');

    // Deleting a tax rate in use is blocked.
    const delBlocked = await world.api.delete(`${base}/tax-rates/${taxRate.id}`).set(world.auth);
    expect(delBlocked.status).toBe(422);
    expect(JSON.stringify(delBlocked.body)).toContain('TAX_RATE_IN_USE');
  });

  it('creates recurring templates, generates scheduled transactions, and builds contact statements', async () => {
    const world = await setupWorld();
    const base = `/api/v1/companies/${world.company.id}/transactions`;

    const customer = (
      await world.api
        .post(`${base}/contacts`)
        .set(world.auth)
        .send({ kind: 'CUSTOMER', name: 'Kuwait Tower Catering' })
    ).body as Contact;

    const tplRes = await world.api
      .post(`${base}/recurring`)
      .set(world.auth)
      .send({
        name: 'Monthly retainer',
        type: 'SALES_INVOICE',
        frequency: 'MONTHLY',
        nextRunDate: '2026-03-01',
        autoPost: true,
        contactId: customer.id,
        counterAccountId: world.account('1260'),
        lines: [{ accountId: world.account('4110'), description: 'Retainer', amount: '100' }],
      });
    expect(tplRes.status).toBe(201);
    const tpl = tplRes.body as RecurringTemplate;

    // Run due as of 2026-03-15 generates the March invoice and advances nextRunDate to 2026-04-01.
    const dueRes = await world.api
      .post(`${base}/recurring/run-due`)
      .set(world.auth)
      .send({ date: '2026-03-15' });
    expect(dueRes.status).toBe(200);
    const dueBody = dueRes.body as { created: Transaction[]; errors: unknown[] };
    expect(dueBody.created).toHaveLength(1);
    expect(dueBody.created[0]!.date).toBe('2026-03-01');
    expect(dueBody.created[0]!.status).toBe('POSTED');

    const templates = (await world.api.get(`${base}/recurring`).set(world.auth))
      .body as RecurringTemplate[];
    expect(templates.find((r) => r.id === tpl.id)?.nextRunDate).toBe('2026-04-01');

    // Run again for April via direct /:templateId/run, then receive a partial payment.
    const aprilRes = await world.api
      .post(`${base}/recurring/${tpl.id}/run`)
      .set(world.auth)
      .send({});
    expect(aprilRes.status).toBe(201);
    const aprilInv = aprilRes.body as Transaction;
    expect(aprilInv.date).toBe('2026-04-01');

    await world.api
      .post(base)
      .set(world.auth)
      .send({
        type: 'CUSTOMER_PAYMENT',
        date: '2026-04-10',
        contactId: customer.id,
        counterAccountId: world.account('1130'),
        appliedToId: aprilInv.id,
        lines: [{ accountId: world.account('1260'), amount: '60' }],
      });

    // Contact statement for April shows opening balance 100.000 (from March), April +100 -60 -> closing 140.000.
    const stmtRes = await world.api
      .get(`${base}/contacts/${customer.id}/statement?from=2026-04-01&to=2026-04-30`)
      .set(world.auth);
    expect(stmtRes.status).toBe(200);
    const stmt = stmtRes.body as ContactStatement;
    expect(stmt.openingBalance).toBe('100.000');
    expect(stmt.closingBalance).toBe('140.000');
    expect(stmt.rows).toHaveLength(2);
    expect(stmt.rows[0]!.runningBalance).toBe('200.000');
    expect(stmt.rows[1]!.runningBalance).toBe('140.000');
    expect(stmt.aging.days1to30).toBe('40.000');
    expect(stmt.aging.days31to60).toBe('100.000');
  });
});
