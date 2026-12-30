import {
  type Contact,
  type ContactInput,
  type ContactKind,
  type ContactStatement,
  type ContactStatementQuery,
  type ConvertTransactionInput,
  fromFils,
  type Page,
  type RecurrenceFrequency,
  type RecurringTemplate,
  type RecurringTemplateInput,
  type RecurringTransactionType,
  type TaxRate,
  type TaxRateInput,
  toFils,
  type Transaction,
  type TransactionInput,
  type TransactionLineInput,
  type TransactionsQuery,
  type TransactionType,
  transactionLineInputSchema,
} from '@nexera/shared';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';
import { findCompany } from '../../lib/company-scope';
import { formatDate, parseDate } from '../../lib/dates';
import { errors } from '../../lib/http-errors';
import { decimalToFils, filsToDecimal } from '../../lib/money';
import type { PrismaClient } from '../../lib/prisma';
import type { Actor } from '../../middleware/authenticate';
import { postJournalInTx } from '../journals/journals.service';

type Tx = Prisma.TransactionClient;

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

const PREFIX: Record<TransactionType, string> = {
  SALES_INVOICE: 'INV',
  SALES_CREDIT_NOTE: 'SCN',
  SUPPLIER_BILL: 'BILL',
  SUPPLIER_CREDIT_NOTE: 'BCN',
  EXPENSE: 'EXP',
  CUSTOMER_PAYMENT: 'RCP',
  SUPPLIER_PAYMENT: 'PAY',
  ESTIMATE: 'EST',
  PURCHASE_ORDER: 'PO',
};

const LABEL: Record<TransactionType, string> = {
  SALES_INVOICE: 'Sales invoice',
  SALES_CREDIT_NOTE: 'Sales credit note',
  SUPPLIER_BILL: 'Supplier bill',
  SUPPLIER_CREDIT_NOTE: 'Supplier credit note',
  EXPENSE: 'Expense',
  CUSTOMER_PAYMENT: 'Customer payment',
  SUPPLIER_PAYMENT: 'Supplier payment',
  ESTIMATE: 'Estimate',
  PURCHASE_ORDER: 'Purchase order',
};

function isNonPosting(type: TransactionType): boolean {
  return type === 'ESTIMATE' || type === 'PURCHASE_ORDER';
}

function isPaymentType(type: TransactionType): boolean {
  return type === 'CUSTOMER_PAYMENT' || type === 'SUPPLIER_PAYMENT';
}

// Types where the header counter-account is debited and detail lines are credited.
function isCounterDebit(type: TransactionType): boolean {
  return type === 'SALES_INVOICE' || type === 'SUPPLIER_CREDIT_NOTE' || type === 'CUSTOMER_PAYMENT';
}

// Invoices and bills stay POSTED until settled; payments, expenses, and credit notes settle on post.
function settlesOnPost(type: TransactionType): boolean {
  return (
    type !== 'SALES_INVOICE' &&
    type !== 'SUPPLIER_BILL' &&
    type !== 'ESTIMATE' &&
    type !== 'PURCHASE_ORDER'
  );
}

function allowedTargetType(type: TransactionType): TransactionType | null {
  if (type === 'CUSTOMER_PAYMENT' || type === 'SALES_CREDIT_NOTE') return 'SALES_INVOICE';
  if (type === 'SUPPLIER_PAYMENT' || type === 'SUPPLIER_CREDIT_NOTE') return 'SUPPLIER_BILL';
  return null;
}

function computeTaxFils(amountFils: bigint, rateMilliPct: bigint): bigint {
  if (rateMilliPct <= 0n || amountFils <= 0n) return 0n;
  // rateMilliPct is percentage * 1000 (e.g. 5% -> 5000). Half-up rounding to nearest fils.
  return (amountFils * rateMilliPct + 50_000n) / 100_000n;
}

function decimalRateToMilliPct(value: Prisma.Decimal | number | string): bigint {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0n;
  return BigInt(Math.round(num * 1000));
}

function advanceDate(base: Date, frequency: RecurrenceFrequency): Date {
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth();
  const d = base.getUTCDate();
  if (frequency === 'WEEKLY') {
    return new Date(Date.UTC(y, m, d + 7));
  }
  const addMonths = frequency === 'MONTHLY' ? 1 : frequency === 'QUARTERLY' ? 3 : 12;
  const targetMonth = m + addMonths;
  const lastDayOfTarget = new Date(Date.UTC(y, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, targetMonth, Math.min(d, lastDayOfTarget)));
}

const txInclude = {
  contact: { select: { name: true } },
  counterAccount: { select: { code: true } },
  journalEntry: { select: { number: true } },
  appliedTo: { select: { number: true } },
  convertedFrom: { select: { number: true } },
  lines: {
    orderBy: { lineNo: 'asc' as const },
    include: {
      account: { select: { code: true } },
      taxRate: { select: { name: true, accountId: true } },
    },
  },
} satisfies Prisma.TransactionInclude;

type TxRow = Prisma.TransactionGetPayload<{ include: typeof txInclude }>;

const taxRateInclude = {
  account: { select: { code: true } },
} satisfies Prisma.TaxRateInclude;

type TaxRateRow = Prisma.TaxRateGetPayload<{ include: typeof taxRateInclude }>;

const recurringInclude = {
  contact: { select: { name: true } },
  counterAccount: { select: { code: true } },
} satisfies Prisma.RecurringTemplateInclude;

type RecurringRow = Prisma.RecurringTemplateGetPayload<{ include: typeof recurringInclude }>;

const storedLinesSchema = z.array(transactionLineInputSchema);

function toContact(row: {
  id: string;
  companyId: string;
  kind: ContactKind;
  name: string;
  email: string;
  phone: string;
  taxNumber: string;
  isActive: boolean;
}): Contact {
  return {
    id: row.id,
    companyId: row.companyId,
    kind: row.kind,
    name: row.name,
    email: row.email,
    phone: row.phone,
    taxNumber: row.taxNumber,
    isActive: row.isActive,
  };
}

function toTaxRate(row: TaxRateRow): TaxRate {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    rate: Number(row.rate)
      .toFixed(3)
      .replace(/\.?0+$/, ''),
    accountId: row.accountId,
    accountCode: row.account.code,
    isActive: row.isActive,
  };
}

function toTransaction(row: TxRow): Transaction {
  const subtotalFils = decimalToFils(row.subtotalAmount);
  const taxFils = decimalToFils(row.taxAmount);
  const totalFils = decimalToFils(row.totalAmount);
  const paidFils = decimalToFils(row.paidAmount);
  const hasDue = !isNonPosting(row.type) && row.status !== 'VOID' && row.status !== 'CONVERTED';
  const dueFils = hasDue && totalFils > paidFils ? totalFils - paidFils : 0n;
  return {
    id: row.id,
    companyId: row.companyId,
    type: row.type,
    status: row.status,
    number: row.number,
    date: formatDate(row.date),
    dueDate: row.dueDate ? formatDate(row.dueDate) : null,
    contactId: row.contactId,
    contactName: row.contact?.name ?? null,
    counterAccountId: row.counterAccountId,
    counterAccountCode: row.counterAccount.code,
    reference: row.reference,
    notes: row.notes,
    subtotalAmount: fromFils(subtotalFils > 0n ? subtotalFils : totalFils - taxFils),
    taxAmount: fromFils(taxFils),
    totalAmount: fromFils(totalFils),
    paidAmount: fromFils(paidFils),
    balanceDue: fromFils(dueFils),
    journalEntryId: row.journalEntryId,
    journalNumber: row.journalEntry?.number ?? null,
    appliedToId: row.appliedToId,
    appliedToNumber: row.appliedTo?.number ?? null,
    convertedFromId: row.convertedFromId,
    convertedFromNumber: row.convertedFrom?.number ?? null,
    lines: row.lines.map((line) => ({
      id: line.id,
      lineNo: line.lineNo,
      accountId: line.accountId,
      accountCode: line.account.code,
      branchId: line.branchId,
      taxRateId: line.taxRateId,
      taxRateName: line.taxRate?.name ?? null,
      taxAmount: fromFils(decimalToFils(line.taxAmount)),
      description: line.description,
      amount: fromFils(decimalToFils(line.amount)),
    })),
  };
}

function toRecurring(row: RecurringRow): RecurringTemplate {
  const parsed = storedLinesSchema.safeParse(row.lines);
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    type: row.type as RecurringTransactionType,
    frequency: row.frequency,
    nextRunDate: formatDate(row.nextRunDate),
    endDate: row.endDate ? formatDate(row.endDate) : null,
    autoPost: row.autoPost,
    contactId: row.contactId,
    contactName: row.contact?.name ?? null,
    counterAccountId: row.counterAccountId,
    counterAccountCode: row.counterAccount.code,
    reference: row.reference,
    notes: row.notes,
    lines: parsed.success ? parsed.data : [],
    isActive: row.isActive,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
  };
}

function buildJournalLines(
  type: TransactionType,
  counterAccountId: string,
  totalFils: bigint,
  lines: readonly {
    accountId: string;
    branchId: string | null;
    description: string;
    amountFils: bigint;
    taxAmountFils: bigint;
    taxAccountId: string | null;
    taxName: string | null;
  }[],
  headerDescription: string,
) {
  const counterDebit = isCounterDebit(type);
  const totalStr = fromFils(totalFils);
  const counterLine = {
    accountId: counterAccountId,
    branchId: null,
    description: headerDescription,
    debit: counterDebit ? totalStr : '0',
    credit: counterDebit ? '0' : totalStr,
  };
  const detailLines = lines.map((line) => {
    const amountStr = fromFils(line.amountFils);
    return {
      accountId: line.accountId,
      branchId: line.branchId,
      description: line.description,
      debit: counterDebit ? '0' : amountStr,
      credit: counterDebit ? amountStr : '0',
    };
  });
  // Group VAT/Sales Tax by tax account so journals stay compact and readable.
  const taxBuckets = new Map<string, { amountFils: bigint; label: string }>();
  for (const line of lines) {
    if (line.taxAmountFils > 0n && line.taxAccountId) {
      const prev = taxBuckets.get(line.taxAccountId);
      taxBuckets.set(line.taxAccountId, {
        amountFils: (prev?.amountFils ?? 0n) + line.taxAmountFils,
        label: prev?.label ?? line.taxName ?? 'Tax',
      });
    }
  }
  const taxLines = [...taxBuckets.entries()].map(([accountId, bucket]) => {
    const taxStr = fromFils(bucket.amountFils);
    return {
      accountId,
      branchId: null,
      description: `${bucket.label} · ${headerDescription}`.slice(0, 300),
      debit: counterDebit ? '0' : taxStr,
      credit: counterDebit ? taxStr : '0',
    };
  });
  const oppositeLines = [...detailLines, ...taxLines];
  return counterDebit ? [counterLine, ...oppositeLines] : [...oppositeLines, counterLine];
}

export function createTransactionsService(deps: { prisma: PrismaClient; now?: () => Date }) {
  const { prisma } = deps;
  const now = deps.now ?? (() => new Date());

  async function validateReferences(
    tx: Tx,
    companyId: string,
    input: {
      type: TransactionType;
      contactId: string | null;
      counterAccountId: string;
      appliedToId: string | null;
      lines: readonly {
        accountId: string;
        branchId: string | null;
        taxRateId?: string | null;
      }[];
    },
  ): Promise<Map<string, { rateMilliPct: bigint; accountId: string; name: string }>> {
    if (input.contactId) {
      const contact = await tx.contact.findFirst({
        where: { id: input.contactId, companyId },
        select: { id: true },
      });
      if (!contact) throw errors.notFound('Contact');
    }
    const taxRateIds = [
      ...new Set(input.lines.map((l) => l.taxRateId).filter((id): id is string => !!id)),
    ];
    if (taxRateIds.length > 0 && isPaymentType(input.type)) {
      throw errors.rule(
        'INVALID_TAX',
        'Tax rates cannot be applied directly to payment transactions',
      );
    }
    const taxMap = new Map<string, { rateMilliPct: bigint; accountId: string; name: string }>();
    if (taxRateIds.length > 0) {
      const rates = await tx.taxRate.findMany({
        where: { id: { in: taxRateIds }, companyId, isActive: true },
        select: { id: true, name: true, rate: true, accountId: true },
      });
      if (rates.length !== taxRateIds.length) {
        throw errors.notFound('Tax rate');
      }
      for (const r of rates) {
        taxMap.set(r.id, {
          rateMilliPct: decimalRateToMilliPct(r.rate),
          accountId: r.accountId,
          name: r.name,
        });
      }
    }
    const accountIds = [
      ...new Set([
        input.counterAccountId,
        ...input.lines.map((l) => l.accountId),
        ...[...taxMap.values()].map((t) => t.accountId),
      ]),
    ];
    const accounts = await tx.account.findMany({
      where: { id: { in: accountIds }, companyId },
      select: { id: true, isActive: true, isPostable: true },
    });
    if (accounts.length !== accountIds.length) {
      throw errors.notFound('Account');
    }
    for (const acc of accounts) {
      if (!acc.isActive || !acc.isPostable) {
        throw errors.rule(
          'ACCOUNT_NOT_POSTABLE',
          'Selected accounts must be active and accept postings',
        );
      }
    }
    if (!isNonPosting(input.type)) {
      for (const line of input.lines) {
        if (line.accountId === input.counterAccountId) {
          throw errors.rule(
            'SAME_ACCOUNT',
            'Line account cannot be the same as the header counter account',
          );
        }
      }
    }
    const branchIds = [
      ...new Set(input.lines.map((line) => line.branchId).filter((id): id is string => !!id)),
    ];
    if (branchIds.length > 0) {
      const branches = await tx.branch.findMany({
        where: { id: { in: branchIds }, companyId },
        select: { id: true },
      });
      if (branches.length !== branchIds.length) {
        throw errors.notFound('Branch');
      }
    }
    if (input.appliedToId) {
      const expectedTarget = allowedTargetType(input.type);
      if (!expectedTarget) {
        throw errors.rule(
          'INVALID_APPLICATION',
          'Only payments and credit notes can be applied to an invoice or bill',
        );
      }
      const target = await tx.transaction.findFirst({
        where: { id: input.appliedToId, companyId },
        select: { id: true, type: true, status: true, contactId: true },
      });
      if (!target) throw errors.notFound('Target transaction');
      if (target.type !== expectedTarget) {
        throw errors.rule(
          'INVALID_APPLICATION',
          'This payment or credit note cannot be applied to that transaction type',
        );
      }
      if (target.status !== 'POSTED') {
        throw errors.rule(
          'INVALID_APPLICATION',
          'Only open posted invoices or bills can receive payments or credit notes',
        );
      }
      if (target.contactId && input.contactId && target.contactId !== input.contactId) {
        throw errors.rule(
          'INVALID_APPLICATION',
          'The selected contact does not match the target invoice or bill',
        );
      }
    }
    return taxMap;
  }

  function computeLineTotals(
    lines: readonly TransactionLineInput[],
    taxMap: Map<string, { rateMilliPct: bigint; accountId: string; name: string }>,
  ) {
    let subtotalFils = 0n;
    let totalTaxFils = 0n;
    const computed = lines.map((line, index) => {
      const amountFils = toFils(line.amount);
      if (amountFils <= 0n) {
        throw errors.rule('INVALID_AMOUNT', 'Every line amount must be greater than zero');
      }
      const rate = line.taxRateId ? taxMap.get(line.taxRateId) : undefined;
      const taxFils = rate ? computeTaxFils(amountFils, rate.rateMilliPct) : 0n;
      subtotalFils += amountFils;
      totalTaxFils += taxFils;
      return {
        lineNo: index + 1,
        accountId: line.accountId,
        branchId: line.branchId ?? null,
        taxRateId: line.taxRateId ?? null,
        description: line.description,
        amountFils,
        taxFils,
      };
    });
    const totalFils = subtotalFils + totalTaxFils;
    if (totalFils <= 0n) {
      throw errors.rule('INVALID_AMOUNT', 'Transaction total must be greater than zero');
    }
    return { subtotalFils, totalTaxFils, totalFils, computed };
  }

  async function applyToTarget(tx: Tx, companyId: string, targetId: string, amountFils: bigint) {
    const locked = await tx.transaction.updateMany({
      where: { id: targetId, companyId, status: 'POSTED' },
      data: { id: targetId },
    });
    if (locked.count === 0) {
      throw errors.rule(
        'INVALID_APPLICATION',
        'Only open posted invoices or bills can receive payments or credit notes',
      );
    }
    const target = await tx.transaction.findUniqueOrThrow({
      where: { id: targetId },
      select: { totalAmount: true, paidAmount: true },
    });
    const totalFils = decimalToFils(target.totalAmount);
    const paidFils = decimalToFils(target.paidAmount);
    const remaining = totalFils - paidFils;
    if (amountFils > remaining) {
      throw errors.rule(
        'PAYMENT_EXCEEDS_BALANCE',
        'Amount exceeds the open balance on the selected invoice or bill',
        { remaining: fromFils(remaining) },
      );
    }
    const nextPaid = paidFils + amountFils;
    await tx.transaction.update({
      where: { id: targetId },
      data: {
        paidAmount: filsToDecimal(nextPaid),
        status: nextPaid >= totalFils ? 'PAID' : 'POSTED',
      },
    });
  }

  async function unapplyFromTarget(
    tx: Tx,
    companyId: string,
    targetId: string,
    amountFils: bigint,
  ) {
    const locked = await tx.transaction.updateMany({
      where: { id: targetId, companyId },
      data: { id: targetId },
    });
    if (locked.count === 0) return;
    const target = await tx.transaction.findUniqueOrThrow({
      where: { id: targetId },
      select: { status: true, totalAmount: true, paidAmount: true },
    });
    if (target.status === 'VOID') return;
    const paidFils = decimalToFils(target.paidAmount);
    const nextPaid = paidFils > amountFils ? paidFils - amountFils : 0n;
    const totalFils = decimalToFils(target.totalAmount);
    await tx.transaction.update({
      where: { id: targetId },
      data: {
        paidAmount: filsToDecimal(nextPaid),
        status: nextPaid >= totalFils ? 'PAID' : 'POSTED',
      },
    });
  }

  async function postInTx(tx: Tx, actor: Actor, companyId: string, row: TxRow) {
    if (isNonPosting(row.type)) {
      const updated = await tx.transaction.update({
        where: { id: row.id },
        data: { status: 'POSTED' },
        include: txInclude,
      });
      await writeAudit(tx, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        action: 'transaction.post',
        entityType: 'transaction',
        entityId: row.id,
        data: { type: row.type, number: row.number },
        ip: actor.ip,
      });
      return updated;
    }
    const totalFils = decimalToFils(row.totalAmount);
    const contactSuffix = row.contact ? ` · ${row.contact.name}` : '';
    const headerDesc = `${LABEL[row.type]} ${row.number}${contactSuffix}`.slice(0, 500);
    const journalLines = buildJournalLines(
      row.type,
      row.counterAccountId,
      totalFils,
      row.lines.map((line) => ({
        accountId: line.accountId,
        branchId: line.branchId,
        description: line.description,
        amountFils: decimalToFils(line.amount),
        taxAmountFils: decimalToFils(line.taxAmount),
        taxAccountId: line.taxRate?.accountId ?? null,
        taxName: line.taxRate?.name ?? null,
      })),
      headerDesc,
    );
    const posted = await postJournalInTx(
      tx,
      actor,
      companyId,
      {
        date: formatDate(row.date),
        description: (row.notes ? `${headerDesc} — ${row.notes}` : headerDesc).slice(0, 500),
        reference: (row.reference || row.number).slice(0, 100),
        source: 'MANUAL',
        lines: journalLines,
      },
      now(),
    );
    if (row.appliedToId) {
      await applyToTarget(tx, companyId, row.appliedToId, totalFils);
    }
    const settled = settlesOnPost(row.type);
    const updated = await tx.transaction.update({
      where: { id: row.id },
      data: {
        status: settled ? 'PAID' : 'POSTED',
        paidAmount: settled ? row.totalAmount : filsToDecimal(0n),
        journalEntryId: posted.id,
      },
      include: txInclude,
    });
    await writeAudit(tx, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      action: 'transaction.post',
      entityType: 'transaction',
      entityId: row.id,
      data: { type: row.type, number: row.number, journalEntryId: posted.id },
      ip: actor.ip,
    });
    return updated;
  }

  async function createInTx(
    tx: Tx,
    actor: Actor,
    companyId: string,
    input: TransactionInput,
    convertedFromId: string | null = null,
  ): Promise<TxRow> {
    const taxMap = await validateReferences(tx, companyId, input);
    const { subtotalFils, totalTaxFils, totalFils, computed } = computeLineTotals(
      input.lines,
      taxMap,
    );
    let number = input.number?.trim();
    if (!number) {
      const count = await tx.transaction.count({ where: { companyId, type: input.type } });
      number = `${PREFIX[input.type]}-${String(count + 1).padStart(4, '0')}`;
    }
    const created = await tx.transaction.create({
      data: {
        tenantId: actor.tenantId,
        companyId,
        type: input.type,
        status: 'DRAFT',
        number,
        date: parseDate(input.date),
        dueDate: input.dueDate ? parseDate(input.dueDate) : null,
        contactId: input.contactId,
        counterAccountId: input.counterAccountId,
        reference: input.reference,
        notes: input.notes,
        subtotalAmount: filsToDecimal(subtotalFils),
        taxAmount: filsToDecimal(totalTaxFils),
        totalAmount: filsToDecimal(totalFils),
        paidAmount: filsToDecimal(0n),
        appliedToId: input.appliedToId,
        convertedFromId,
        createdById: actor.userId,
        lines: {
          create: computed.map((line) => ({
            lineNo: line.lineNo,
            accountId: line.accountId,
            branchId: line.branchId,
            taxRateId: line.taxRateId,
            description: line.description,
            amount: filsToDecimal(line.amountFils),
            taxAmount: filsToDecimal(line.taxFils),
          })),
        },
      },
      include: txInclude,
    });
    if (input.post) {
      return postInTx(tx, actor, companyId, created);
    }
    await writeAudit(tx, {
      tenantId: actor.tenantId,
      userId: actor.userId,
      action: 'transaction.create',
      entityType: 'transaction',
      entityId: created.id,
      data: { type: created.type, number: created.number },
      ip: actor.ip,
    });
    return created;
  }

  return {
    // ── Contacts ──────────────────────────────────────────────────────────────
    async listContacts(actor: Actor, companyId: string, kind?: ContactKind): Promise<Contact[]> {
      await findCompany(prisma, actor.tenantId, companyId);
      const rows = await prisma.contact.findMany({
        where: {
          companyId,
          ...(kind && kind !== 'BOTH' ? { kind: { in: [kind, 'BOTH'] } } : {}),
        },
        orderBy: [{ name: 'asc' }],
      });
      return rows.map(toContact);
    },

    async createContact(actor: Actor, companyId: string, input: ContactInput): Promise<Contact> {
      await findCompany(prisma, actor.tenantId, companyId);
      const row = await prisma.contact.create({
        data: {
          tenantId: actor.tenantId,
          companyId,
          kind: input.kind,
          name: input.name,
          email: input.email,
          phone: input.phone,
          taxNumber: input.taxNumber,
        },
      });
      await writeAudit(prisma, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        action: 'contact.create',
        entityType: 'contact',
        entityId: row.id,
        data: { name: row.name, kind: row.kind },
        ip: actor.ip,
      });
      return toContact(row);
    },

    async updateContact(
      actor: Actor,
      companyId: string,
      contactId: string,
      input: ContactInput,
    ): Promise<Contact> {
      await findCompany(prisma, actor.tenantId, companyId);
      const existing = await prisma.contact.findFirst({ where: { id: contactId, companyId } });
      if (!existing) throw errors.notFound('Contact');
      const row = await prisma.contact.update({
        where: { id: contactId },
        data: {
          kind: input.kind,
          name: input.name,
          email: input.email,
          phone: input.phone,
          taxNumber: input.taxNumber,
        },
      });
      await writeAudit(prisma, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        action: 'contact.update',
        entityType: 'contact',
        entityId: row.id,
        data: { name: row.name, kind: row.kind },
        ip: actor.ip,
      });
      return toContact(row);
    },

    async deleteContact(actor: Actor, companyId: string, contactId: string): Promise<void> {
      await findCompany(prisma, actor.tenantId, companyId);
      await prisma.$transaction(async (tx) => {
        const locked = await tx.contact.updateMany({
          where: { id: contactId, companyId },
          data: { id: contactId },
        });
        if (locked.count === 0) throw errors.notFound('Contact');
        const [txCount, recurringCount] = await Promise.all([
          tx.transaction.count({ where: { contactId, companyId } }),
          tx.recurringTemplate.count({ where: { contactId, companyId } }),
        ]);
        if (txCount + recurringCount > 0) {
          throw errors.rule(
            'CONTACT_IN_USE',
            'This contact has transactions or recurring templates and cannot be deleted',
            { transactions: txCount, recurringTemplates: recurringCount },
          );
        }
        await tx.contact.delete({ where: { id: contactId } });
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'contact.delete',
          entityType: 'contact',
          entityId: contactId,
          ip: actor.ip,
        });
      });
    },

    async getContactStatement(
      actor: Actor,
      companyId: string,
      contactId: string,
      query: ContactStatementQuery,
    ): Promise<ContactStatement> {
      await findCompany(prisma, actor.tenantId, companyId);
      const contact = await prisma.contact.findFirst({ where: { id: contactId, companyId } });
      if (!contact) throw errors.notFound('Contact');

      const todayStr = formatDate(now());
      const fromStr = query.from ?? `${todayStr.slice(0, 4)}-01-01`;
      const toStr = query.to ?? todayStr;
      const fromDate = parseDate(fromStr);
      const toDate = parseDate(toStr);

      const perspective: 'CUSTOMER' | 'SUPPLIER' =
        query.perspective ?? (contact.kind === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER');
      const types: TransactionType[] =
        perspective === 'CUSTOMER'
          ? ['SALES_INVOICE', 'SALES_CREDIT_NOTE', 'CUSTOMER_PAYMENT']
          : ['SUPPLIER_BILL', 'SUPPLIER_CREDIT_NOTE', 'SUPPLIER_PAYMENT'];
      const debitDoc: TransactionType =
        perspective === 'CUSTOMER' ? 'SALES_INVOICE' : 'SUPPLIER_BILL';

      const rawDocs = await prisma.transaction.findMany({
        where: {
          companyId,
          OR: [{ contactId }, { appliedTo: { contactId } }],
          type: { in: types },
          status: { in: ['POSTED', 'PAID', 'VOID'] },
          date: { lte: toDate },
        },
        include: {
          journalEntry: { select: { reversedBy: { select: { date: true } } } },
        },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      // Keep documents active as of toDate (including docs only voided after toDate).
      const docs = rawDocs.filter((doc) => {
        if (doc.status !== 'VOID') return true;
        const revDate = doc.journalEntry?.reversedBy?.date;
        return revDate ? revDate > toDate : false;
      });

      let openingFils = 0n;
      const rows: ContactStatement['rows'] = [];
      let runningFils = 0n;
      const appliedAsOfTo = new Map<string, bigint>();

      for (const doc of docs) {
        const amt = decimalToFils(doc.totalAmount);
        if (doc.type !== debitDoc && doc.appliedToId) {
          appliedAsOfTo.set(doc.appliedToId, (appliedAsOfTo.get(doc.appliedToId) ?? 0n) + amt);
        }
        const signed = doc.type === debitDoc ? amt : -amt;
        if (doc.date < fromDate) {
          openingFils += signed;
        } else {
          if (rows.length === 0) runningFils = openingFils;
          runningFils += signed;
          rows.push({
            id: doc.id,
            date: formatDate(doc.date),
            dueDate: doc.dueDate ? formatDate(doc.dueDate) : null,
            type: doc.type,
            number: doc.number,
            reference: doc.reference,
            status: doc.status === 'VOID' ? 'POSTED' : doc.status,
            amount: fromFils(amt),
            signedAmount: fromFils(signed),
            runningBalance: fromFils(runningFils),
          });
        }
      }
      const closingFils = rows.length === 0 ? openingFils : runningFils;

      // Historical aging buckets across invoices/bills open as of toDate.
      let current = 0n;
      let days1to30 = 0n;
      let days31to60 = 0n;
      let days61to90 = 0n;
      let over90 = 0n;
      const msPerDay = 86_400_000;
      for (const doc of docs) {
        if (doc.type !== debitDoc) continue;
        const openFils = decimalToFils(doc.totalAmount) - (appliedAsOfTo.get(doc.id) ?? 0n);
        if (openFils <= 0n) continue;
        const refDate = doc.dueDate ?? doc.date;
        const overdueDays = Math.floor((toDate.getTime() - refDate.getTime()) / msPerDay);
        if (overdueDays <= 0) current += openFils;
        else if (overdueDays <= 30) days1to30 += openFils;
        else if (overdueDays <= 60) days31to60 += openFils;
        else if (overdueDays <= 90) days61to90 += openFils;
        else over90 += openFils;
      }

      return {
        contact: toContact(contact),
        perspective,
        from: fromStr,
        to: toStr,
        openingBalance: fromFils(openingFils),
        closingBalance: fromFils(closingFils),
        aging: {
          current: fromFils(current),
          days1to30: fromFils(days1to30),
          days31to60: fromFils(days31to60),
          days61to90: fromFils(days61to90),
          over90: fromFils(over90),
        },
        rows,
      };
    },

    // ── Tax Rates ─────────────────────────────────────────────────────────────
    async listTaxRates(actor: Actor, companyId: string): Promise<TaxRate[]> {
      await findCompany(prisma, actor.tenantId, companyId);
      const rows = await prisma.taxRate.findMany({
        where: { companyId },
        include: taxRateInclude,
        orderBy: [{ name: 'asc' }],
      });
      return rows.map(toTaxRate);
    },

    async createTaxRate(actor: Actor, companyId: string, input: TaxRateInput): Promise<TaxRate> {
      await findCompany(prisma, actor.tenantId, companyId);
      const account = await prisma.account.findFirst({
        where: { id: input.accountId, companyId },
        select: { id: true, isActive: true, isPostable: true },
      });
      if (!account) throw errors.notFound('Account');
      if (!account.isActive || !account.isPostable) {
        throw errors.rule(
          'ACCOUNT_NOT_POSTABLE',
          'Selected accounts must be active and accept postings',
        );
      }
      try {
        const row = await prisma.taxRate.create({
          data: {
            tenantId: actor.tenantId,
            companyId,
            name: input.name,
            rate: input.rate.toFixed(3),
            accountId: input.accountId,
            isActive: input.isActive,
          },
          include: taxRateInclude,
        });
        await writeAudit(prisma, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'tax_rate.create',
          entityType: 'tax_rate',
          entityId: row.id,
          data: { name: row.name, rate: input.rate },
          ip: actor.ip,
        });
        return toTaxRate(row);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.conflict('TAX_RATE_NAME_TAKEN', 'A tax rate with this name already exists');
        }
        throw error;
      }
    },

    async updateTaxRate(
      actor: Actor,
      companyId: string,
      taxRateId: string,
      input: TaxRateInput,
    ): Promise<TaxRate> {
      await findCompany(prisma, actor.tenantId, companyId);
      const existing = await prisma.taxRate.findFirst({ where: { id: taxRateId, companyId } });
      if (!existing) throw errors.notFound('Tax rate');
      const account = await prisma.account.findFirst({
        where: { id: input.accountId, companyId },
        select: { id: true, isActive: true, isPostable: true },
      });
      if (!account) throw errors.notFound('Account');
      if (!account.isActive || !account.isPostable) {
        throw errors.rule(
          'ACCOUNT_NOT_POSTABLE',
          'Selected accounts must be active and accept postings',
        );
      }
      try {
        const row = await prisma.taxRate.update({
          where: { id: taxRateId },
          data: {
            name: input.name,
            rate: input.rate.toFixed(3),
            accountId: input.accountId,
            isActive: input.isActive,
          },
          include: taxRateInclude,
        });
        await writeAudit(prisma, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'tax_rate.update',
          entityType: 'tax_rate',
          entityId: row.id,
          data: { name: row.name, rate: input.rate },
          ip: actor.ip,
        });
        return toTaxRate(row);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.conflict('TAX_RATE_NAME_TAKEN', 'A tax rate with this name already exists');
        }
        throw error;
      }
    },

    async deleteTaxRate(actor: Actor, companyId: string, taxRateId: string): Promise<void> {
      await findCompany(prisma, actor.tenantId, companyId);
      await prisma.$transaction(async (tx) => {
        const locked = await tx.taxRate.updateMany({
          where: { id: taxRateId, companyId },
          data: { id: taxRateId },
        });
        if (locked.count === 0) throw errors.notFound('Tax rate');
        const used = await tx.transactionLine.count({ where: { taxRateId } });
        if (used > 0) {
          throw errors.rule(
            'TAX_RATE_IN_USE',
            'This tax rate is used on transactions and cannot be deleted',
            { lines: used },
          );
        }
        await tx.taxRate.delete({ where: { id: taxRateId } });
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'tax_rate.delete',
          entityType: 'tax_rate',
          entityId: taxRateId,
          ip: actor.ip,
        });
      });
    },

    // ── Transactions ──────────────────────────────────────────────────────────
    async list(
      actor: Actor,
      companyId: string,
      query: TransactionsQuery,
    ): Promise<Page<Transaction>> {
      await findCompany(prisma, actor.tenantId, companyId);
      const where: Prisma.TransactionWhereInput = {
        companyId,
        ...(query.type ? { type: query.type } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.contactId ? { contactId: query.contactId } : {}),
        ...(query.from || query.to
          ? {
              date: {
                ...(query.from ? { gte: parseDate(query.from) } : {}),
                ...(query.to ? { lte: parseDate(query.to) } : {}),
              },
            }
          : {}),
      };
      const [rows, total] = await Promise.all([
        prisma.transaction.findMany({
          where,
          include: txInclude,
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
        prisma.transaction.count({ where }),
      ]);
      return {
        items: rows.map(toTransaction),
        total,
        page: query.page,
        pageSize: query.pageSize,
      };
    },

    async get(actor: Actor, companyId: string, id: string): Promise<Transaction> {
      await findCompany(prisma, actor.tenantId, companyId);
      const row = await prisma.transaction.findFirst({
        where: { id, companyId },
        include: txInclude,
      });
      if (!row) throw errors.notFound('Transaction');
      return toTransaction(row);
    },

    async create(actor: Actor, companyId: string, input: TransactionInput): Promise<Transaction> {
      await findCompany(prisma, actor.tenantId, companyId);
      const result = await prisma.$transaction((tx) => createInTx(tx, actor, companyId, input));
      return toTransaction(result);
    },

    async post(actor: Actor, companyId: string, id: string): Promise<Transaction> {
      await findCompany(prisma, actor.tenantId, companyId);
      const result = await prisma.$transaction(async (tx) => {
        const locked = await tx.transaction.updateMany({
          where: { id, companyId, status: 'DRAFT' },
          data: { id },
        });
        if (locked.count === 0) {
          const existing = await tx.transaction.findFirst({ where: { id, companyId } });
          if (!existing) throw errors.notFound('Transaction');
          throw errors.rule('TRANSACTION_NOT_DRAFT', 'Only draft transactions can be posted');
        }
        const row = await tx.transaction.findUniqueOrThrow({ where: { id }, include: txInclude });
        return postInTx(tx, actor, companyId, row);
      });
      return toTransaction(result);
    },

    async convert(
      actor: Actor,
      companyId: string,
      id: string,
      input: ConvertTransactionInput,
    ): Promise<Transaction> {
      await findCompany(prisma, actor.tenantId, companyId);
      const result = await prisma.$transaction(async (tx) => {
        const locked = await tx.transaction.updateMany({
          where: {
            id,
            companyId,
            type: { in: ['ESTIMATE', 'PURCHASE_ORDER'] },
            status: { in: ['DRAFT', 'POSTED'] },
          },
          data: { id },
        });
        if (locked.count === 0) {
          const existing = await tx.transaction.findFirst({ where: { id, companyId } });
          if (!existing) throw errors.notFound('Transaction');
          throw errors.rule(
            'INVALID_CONVERSION',
            'Only open estimates or purchase orders can be converted',
          );
        }
        const source = await tx.transaction.findUniqueOrThrow({
          where: { id },
          include: txInclude,
        });
        const targetType: TransactionType =
          source.type === 'ESTIMATE' ? 'SALES_INVOICE' : 'SUPPLIER_BILL';
        const target = await createInTx(
          tx,
          actor,
          companyId,
          {
            type: targetType,
            date: input.date ?? formatDate(now()),
            dueDate: input.dueDate ?? (source.dueDate ? formatDate(source.dueDate) : null),
            contactId: source.contactId,
            counterAccountId: source.counterAccountId,
            reference: source.reference || source.number,
            notes: source.notes,
            appliedToId: null,
            post: input.post,
            lines: source.lines.map((line) => ({
              accountId: line.accountId,
              branchId: line.branchId,
              taxRateId: line.taxRateId,
              description: line.description,
              amount: fromFils(decimalToFils(line.amount)),
            })),
          },
          source.id,
        );
        await tx.transaction.update({
          where: { id: source.id },
          data: { status: 'CONVERTED' },
        });
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'transaction.convert',
          entityType: 'transaction',
          entityId: source.id,
          data: { sourceNumber: source.number, targetId: target.id, targetNumber: target.number },
          ip: actor.ip,
        });
        return target;
      });
      return toTransaction(result);
    },

    async voidTransaction(
      actor: Actor,
      companyId: string,
      id: string,
      voidDate?: string,
    ): Promise<Transaction> {
      await findCompany(prisma, actor.tenantId, companyId);
      const result = await prisma.$transaction(async (tx) => {
        const locked = await tx.transaction.updateMany({
          where: { id, companyId, status: { in: ['POSTED', 'PAID'] } },
          data: { id },
        });
        if (locked.count === 0) {
          const existing = await tx.transaction.findFirst({ where: { id, companyId } });
          if (!existing) throw errors.notFound('Transaction');
          throw errors.rule('TRANSACTION_NOT_POSTED', 'Only posted transactions can be voided');
        }
        const row = await tx.transaction.findUniqueOrThrow({ where: { id }, include: txInclude });
        const applications = await tx.transaction.count({
          where: { appliedToId: id, companyId, status: { not: 'VOID' } },
        });
        if (applications > 0) {
          throw errors.rule(
            'TRANSACTION_HAS_APPLICATIONS',
            'Void applied payments or credit notes before voiding this document',
            { applications },
          );
        }
        const totalFils = decimalToFils(row.totalAmount);
        if (row.journalEntryId) {
          let tipId = row.journalEntryId;
          let tipDate = row.date;
          let depth = 0;
          while (true) {
            const next = await tx.journalEntry.findUnique({
              where: { id: tipId },
              select: { date: true, reversedBy: { select: { id: true, date: true } } },
            });
            if (next && next.date > tipDate) tipDate = next.date;
            if (!next?.reversedBy) break;
            tipId = next.reversedBy.id;
            if (next.reversedBy.date > tipDate) tipDate = next.reversedBy.date;
            depth += 1;
          }
          if (depth % 2 === 0) {
            const origEntry = await tx.journalEntry.findUnique({
              where: { id: row.journalEntryId },
              include: { lines: { orderBy: { lineNo: 'asc' } } },
            });
            const flippedLines =
              origEntry && origEntry.lines.length > 0
                ? origEntry.lines.map((line) => ({
                    accountId: line.accountId,
                    branchId: line.branchId,
                    description: `Void ${LABEL[row.type]} ${row.number}`,
                    debit: fromFils(decimalToFils(line.credit)),
                    credit: fromFils(decimalToFils(line.debit)),
                  }))
                : buildJournalLines(
                    row.type,
                    row.counterAccountId,
                    totalFils,
                    row.lines.map((line) => ({
                      accountId: line.accountId,
                      branchId: line.branchId,
                      description: line.description,
                      amountFils: decimalToFils(line.amount),
                      taxAmountFils: decimalToFils(line.taxAmount),
                      taxAccountId: line.taxRate?.accountId ?? null,
                      taxName: line.taxRate?.name ?? null,
                    })),
                    `Void ${LABEL[row.type]} ${row.number}`,
                  ).map((line) => ({
                    ...line,
                    debit: line.credit,
                    credit: line.debit,
                  }));
            let reversalDate = formatDate(tipDate);
            if (voidDate) {
              if (parseDate(voidDate) < tipDate) {
                throw errors.rule(
                  'REVERSAL_BEFORE_ORIGINAL',
                  'A reversal cannot be dated before the latest journal entry',
                );
              }
              reversalDate = voidDate;
            } else {
              const accountIds = [...new Set(flippedLines.map((line) => line.accountId))];
              const lockedBank = await tx.bankAccount.findFirst({
                where: {
                  companyId,
                  accountId: { in: accountIds },
                  reconciledUntil: { gte: tipDate },
                },
                orderBy: { reconciledUntil: 'desc' },
                select: { reconciledUntil: true },
              });
              let minDate = tipDate;
              if (lockedBank?.reconciledUntil) {
                const nextDay = new Date(lockedBank.reconciledUntil);
                nextDay.setUTCDate(nextDay.getUTCDate() + 1);
                if (nextDay > minDate) minDate = nextDay;
              }
              const openPeriod = await tx.period.findFirst({
                where: {
                  companyId,
                  status: 'OPEN',
                  endDate: { gte: minDate },
                },
                orderBy: { startDate: 'asc' },
                select: { startDate: true },
              });
              if (openPeriod) {
                const chosen = openPeriod.startDate > minDate ? openPeriod.startDate : minDate;
                const today = parseDate(formatDate(now()));
                if (chosen <= today) {
                  reversalDate = formatDate(chosen);
                }
              }
            }
            await postJournalInTx(
              tx,
              actor,
              companyId,
              {
                date: reversalDate,
                description: `Void ${LABEL[row.type]} ${row.number}`.slice(0, 500),
                reference: (row.reference || row.number).slice(0, 100),
                source: 'REVERSAL',
                reversesId: tipId,
                lines: flippedLines,
              },
              now(),
            );
          }
        }
        if (row.appliedToId) {
          await unapplyFromTarget(tx, companyId, row.appliedToId, totalFils);
        }
        const updated = await tx.transaction.update({
          where: { id: row.id },
          data: { status: 'VOID', paidAmount: filsToDecimal(0n) },
          include: txInclude,
        });
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'transaction.void',
          entityType: 'transaction',
          entityId: row.id,
          data: { type: row.type, number: row.number },
          ip: actor.ip,
        });
        return updated;
      });
      return toTransaction(result);
    },

    async deleteDraft(actor: Actor, companyId: string, id: string): Promise<void> {
      await findCompany(prisma, actor.tenantId, companyId);
      await prisma.$transaction(async (tx) => {
        const deleted = await tx.transaction.deleteMany({
          where: { id, companyId, status: 'DRAFT' },
        });
        if (deleted.count === 0) {
          const existing = await tx.transaction.findFirst({ where: { id, companyId } });
          if (!existing) throw errors.notFound('Transaction');
          throw errors.rule('TRANSACTION_NOT_DRAFT', 'Only draft transactions can be deleted');
        }
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'transaction.delete',
          entityType: 'transaction',
          entityId: id,
          ip: actor.ip,
        });
      });
    },

    // ── Recurring Templates ───────────────────────────────────────────────────
    async listRecurring(actor: Actor, companyId: string): Promise<RecurringTemplate[]> {
      await findCompany(prisma, actor.tenantId, companyId);
      const rows = await prisma.recurringTemplate.findMany({
        where: { companyId },
        include: recurringInclude,
        orderBy: [{ isActive: 'desc' }, { nextRunDate: 'asc' }, { name: 'asc' }],
      });
      return rows.map(toRecurring);
    },

    async createRecurring(
      actor: Actor,
      companyId: string,
      input: RecurringTemplateInput,
    ): Promise<RecurringTemplate> {
      await findCompany(prisma, actor.tenantId, companyId);
      const row = await prisma.$transaction(async (tx) => {
        const taxMap = await validateReferences(tx, companyId, {
          type: input.type,
          contactId: input.contactId,
          counterAccountId: input.counterAccountId,
          appliedToId: null,
          lines: input.lines,
        });
        computeLineTotals(input.lines, taxMap);
        const created = await tx.recurringTemplate.create({
          data: {
            tenantId: actor.tenantId,
            companyId,
            name: input.name,
            type: input.type,
            frequency: input.frequency,
            nextRunDate: parseDate(input.nextRunDate),
            endDate: input.endDate ? parseDate(input.endDate) : null,
            autoPost: input.autoPost,
            contactId: input.contactId,
            counterAccountId: input.counterAccountId,
            reference: input.reference,
            notes: input.notes,
            lines: input.lines,
            isActive: input.isActive,
            createdById: actor.userId,
          },
          include: recurringInclude,
        });
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'recurring.create',
          entityType: 'recurring_template',
          entityId: created.id,
          data: { name: created.name, type: created.type, frequency: created.frequency },
          ip: actor.ip,
        });
        return created;
      });
      return toRecurring(row);
    },

    async updateRecurring(
      actor: Actor,
      companyId: string,
      templateId: string,
      input: RecurringTemplateInput,
    ): Promise<RecurringTemplate> {
      await findCompany(prisma, actor.tenantId, companyId);
      const row = await prisma.$transaction(async (tx) => {
        const existing = await tx.recurringTemplate.findFirst({
          where: { id: templateId, companyId },
        });
        if (!existing) throw errors.notFound('Recurring template');
        const taxMap = await validateReferences(tx, companyId, {
          type: input.type,
          contactId: input.contactId,
          counterAccountId: input.counterAccountId,
          appliedToId: null,
          lines: input.lines,
        });
        computeLineTotals(input.lines, taxMap);
        const updated = await tx.recurringTemplate.update({
          where: { id: templateId },
          data: {
            name: input.name,
            type: input.type,
            frequency: input.frequency,
            nextRunDate: parseDate(input.nextRunDate),
            endDate: input.endDate ? parseDate(input.endDate) : null,
            autoPost: input.autoPost,
            contactId: input.contactId,
            counterAccountId: input.counterAccountId,
            reference: input.reference,
            notes: input.notes,
            lines: input.lines,
            isActive: input.isActive,
          },
          include: recurringInclude,
        });
        await writeAudit(tx, {
          tenantId: actor.tenantId,
          userId: actor.userId,
          action: 'recurring.update',
          entityType: 'recurring_template',
          entityId: updated.id,
          data: { name: updated.name, isActive: updated.isActive },
          ip: actor.ip,
        });
        return updated;
      });
      return toRecurring(row);
    },

    async deleteRecurring(actor: Actor, companyId: string, templateId: string): Promise<void> {
      await findCompany(prisma, actor.tenantId, companyId);
      const deleted = await prisma.recurringTemplate.deleteMany({
        where: { id: templateId, companyId },
      });
      if (deleted.count === 0) throw errors.notFound('Recurring template');
      await writeAudit(prisma, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        action: 'recurring.delete',
        entityType: 'recurring_template',
        entityId: templateId,
        ip: actor.ip,
      });
    },

    async runRecurring(
      actor: Actor,
      companyId: string,
      templateId: string,
      overrideDate?: string,
      canPost = true,
      maxNextRunDate?: Date,
    ): Promise<Transaction> {
      await findCompany(prisma, actor.tenantId, companyId);
      const result = await prisma.$transaction(async (tx) => {
        const locked = await tx.recurringTemplate.updateMany({
          where: { id: templateId, companyId },
          data: { id: templateId },
        });
        if (locked.count === 0) throw errors.notFound('Recurring template');
        const template = await tx.recurringTemplate.findUniqueOrThrow({
          where: { id: templateId },
        });
        if (!template.isActive) {
          throw errors.rule('RECURRING_INACTIVE', 'Recurring template is inactive');
        }
        if (maxNextRunDate && template.nextRunDate > maxNextRunDate) {
          throw errors.rule('RECURRING_NOT_DUE', 'Recurring template is not due yet');
        }
        const runDate = overrideDate ? parseDate(overrideDate) : template.nextRunDate;
        if (template.endDate && runDate > template.endDate) {
          if (!overrideDate) {
            await tx.recurringTemplate.update({
              where: { id: template.id },
              data: { isActive: false },
            });
          }
          return null;
        }
        const lines = storedLinesSchema.parse(template.lines);
        const shouldPost = template.autoPost && canPost;
        const created = await createInTx(tx, actor, companyId, {
          type: template.type,
          date: formatDate(runDate),
          dueDate: null,
          contactId: template.contactId,
          counterAccountId: template.counterAccountId,
          reference: template.reference || template.name,
          notes: template.notes,
          appliedToId: null,
          post: shouldPost,
          lines,
        });
        const nextDate = advanceDate(runDate, template.frequency);
        const expired = template.endDate ? nextDate > template.endDate : false;
        await tx.recurringTemplate.update({
          where: { id: template.id },
          data: {
            nextRunDate: nextDate,
            lastRunAt: now(),
            ...(expired ? { isActive: false } : {}),
          },
        });
        return created;
      });
      if (!result) {
        throw errors.rule('RECURRING_EXPIRED', 'Recurring template has passed its end date');
      }
      return toTransaction(result);
    },

    async runDueRecurring(
      actor: Actor,
      companyId: string,
      asOf?: string,
      canPost = true,
    ): Promise<{
      created: Transaction[];
      errors: { templateId: string; name: string; message: string }[];
    }> {
      await findCompany(prisma, actor.tenantId, companyId);
      const cutoff = parseDate(asOf ?? formatDate(now()));
      const due = await prisma.recurringTemplate.findMany({
        where: { companyId, isActive: true, nextRunDate: { lte: cutoff } },
        orderBy: [{ nextRunDate: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      });
      const created: Transaction[] = [];
      const failed: { templateId: string; name: string; message: string }[] = [];
      for (const tpl of due) {
        try {
          const tx = await this.runRecurring(actor, companyId, tpl.id, undefined, canPost, cutoff);
          created.push(tx);
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          if (
            code === 'RECURRING_NOT_DUE' ||
            code === 'RECURRING_INACTIVE' ||
            code === 'RECURRING_EXPIRED'
          ) {
            continue;
          }
          failed.push({
            templateId: tpl.id,
            name: tpl.name,
            message: err instanceof Error ? err.message : 'Failed to generate transaction',
          });
        }
      }
      return { created, errors: failed };
    },
  };
}

export type TransactionsService = ReturnType<typeof createTransactionsService>;
