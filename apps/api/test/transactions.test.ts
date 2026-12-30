import type { Contact, Journal, Transaction } from '@nexera/shared';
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
});
