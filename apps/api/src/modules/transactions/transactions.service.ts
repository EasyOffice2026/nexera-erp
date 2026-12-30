import {
  type Contact,
  type ContactInput,
  type ContactKind,
  fromFils,
  type Page,
  toFils,
  type Transaction,
  type TransactionInput,
  type TransactionLineInput,
  type TransactionsQuery,
  type TransactionType,
} from '@nexera/shared';
import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from '../../lib/audit';
import { formatDate, parseDate } from '../../lib/dates';
import { errors } from '../../lib/http-errors';
import { decimalToFils, filsToDecimal } from '../../lib/money';
import type { PrismaClient } from '../../lib/prisma';
import type { Actor } from '../../middleware/authenticate';
import { findCompany } from '../../lib/company-scope';
import { postJournalInTx } from '../journals/journals.service';

type Tx = Prisma.TransactionClient;

const PREFIX: Record<TransactionType, string> = {
  SALES_INVOICE: 'INV',
  SALES_CREDIT_NOTE: 'SCN',
  SUPPLIER_BILL: 'BILL',
  SUPPLIER_CREDIT_NOTE: 'BCN',
  EXPENSE: 'EXP',
  CUSTOMER_PAYMENT: 'RCP',
  SUPPLIER_PAYMENT: 'PAY',
};

const LABEL: Record<TransactionType, string> = {
  SALES_INVOICE: 'Sales invoice',
  SALES_CREDIT_NOTE: 'Sales credit note',
  SUPPLIER_BILL: 'Supplier bill',
  SUPPLIER_CREDIT_NOTE: 'Supplier credit note',
  EXPENSE: 'Expense',
  CUSTOMER_PAYMENT: 'Customer payment',
  SUPPLIER_PAYMENT: 'Supplier payment',
};

// Types where the header counter-account is debited and detail lines are credited.
function isCounterDebit(type: TransactionType): boolean {
  return type === 'SALES_INVOICE' || type === 'SUPPLIER_CREDIT_NOTE' || type === 'CUSTOMER_PAYMENT';
}

// Invoices and bills stay POSTED until settled; payments, expenses, and credit notes settle on post.
function settlesOnPost(type: TransactionType): boolean {
  return type !== 'SALES_INVOICE' && type !== 'SUPPLIER_BILL';
}

function allowedTargetType(type: TransactionType): TransactionType | null {
  if (type === 'CUSTOMER_PAYMENT' || type === 'SALES_CREDIT_NOTE') return 'SALES_INVOICE';
  if (type === 'SUPPLIER_PAYMENT' || type === 'SUPPLIER_CREDIT_NOTE') return 'SUPPLIER_BILL';
  return null;
}

const txInclude = {
  contact: { select: { name: true } },
  counterAccount: { select: { code: true } },
  journalEntry: { select: { number: true } },
  appliedTo: { select: { number: true } },
  lines: {
    orderBy: { lineNo: 'asc' as const },
    include: { account: { select: { code: true } } },
  },
} satisfies Prisma.TransactionInclude;

type TxRow = Prisma.TransactionGetPayload<{ include: typeof txInclude }>;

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

function toTransaction(row: TxRow): Transaction {
  const totalFils = decimalToFils(row.totalAmount);
  const paidFils = decimalToFils(row.paidAmount);
  const dueFils = row.status === 'VOID' ? 0n : totalFils > paidFils ? totalFils - paidFils : 0n;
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
    totalAmount: fromFils(totalFils),
    paidAmount: fromFils(paidFils),
    balanceDue: fromFils(dueFils),
    journalEntryId: row.journalEntryId,
    journalNumber: row.journalEntry?.number ?? null,
    appliedToId: row.appliedToId,
    appliedToNumber: row.appliedTo?.number ?? null,
    lines: row.lines.map((line) => ({
      id: line.id,
      lineNo: line.lineNo,
      accountId: line.accountId,
      accountCode: line.account.code,
      branchId: line.branchId,
      description: line.description,
      amount: fromFils(decimalToFils(line.amount)),
    })),
  };
}

function computeTotalFils(lines: readonly TransactionLineInput[]): bigint {
  let total = 0n;
  for (const line of lines) {
    const fils = toFils(line.amount);
    if (fils <= 0n) {
      throw errors.rule('INVALID_AMOUNT', 'Every line amount must be greater than zero');
    }
    total += fils;
  }
  if (total <= 0n) {
    throw errors.rule('INVALID_AMOUNT', 'Transaction total must be greater than zero');
  }
  return total;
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
  return counterDebit ? [counterLine, ...detailLines] : [...detailLines, counterLine];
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
      lines: readonly { accountId: string; branchId: string | null }[];
    },
  ) {
    if (input.contactId) {
      const contact = await tx.contact.findFirst({
        where: { id: input.contactId, companyId },
        select: { id: true },
      });
      if (!contact) throw errors.notFound('Contact');
    }
    const accountIds = [
      ...new Set([input.counterAccountId, ...input.lines.map((line) => line.accountId)]),
    ];
    const accounts = await tx.account.findMany({
      where: { id: { in: accountIds }, companyId, isPostable: true, isActive: true },
      select: { id: true },
    });
    if (accounts.length !== accountIds.length) {
      throw errors.rule('INVALID_ACCOUNT', 'Choose active postable accounts of this company');
    }
    for (const line of input.lines) {
      if (line.accountId === input.counterAccountId) {
        throw errors.rule('INVALID_ACCOUNT', 'Line account must differ from the header account');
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

  return {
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
        data: { kind: row.kind, name: row.name },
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
        data: { kind: row.kind, name: row.name },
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
        const used = await tx.transaction.count({ where: { contactId, companyId } });
        if (used > 0) {
          throw errors.rule(
            'CONTACT_IN_USE',
            'This contact has transactions and cannot be deleted',
            { transactions: used },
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
      const totalFils = computeTotalFils(input.lines);
      const result = await prisma.$transaction(async (tx) => {
        await validateReferences(tx, companyId, input);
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
            totalAmount: filsToDecimal(totalFils),
            paidAmount: filsToDecimal(0n),
            appliedToId: input.appliedToId,
            createdById: actor.userId,
            lines: {
              create: input.lines.map((line, index) => ({
                lineNo: index + 1,
                accountId: line.accountId,
                branchId: line.branchId,
                description: line.description,
                amount: filsToDecimal(toFils(line.amount)),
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
      });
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
          // Even depth means the original entry is still net-active in the ledger (not reversed,
          // or its reversal was itself reversed), so we must post a reversal linked to the tip.
          if (depth % 2 === 0) {
            const originalLines = buildJournalLines(
              row.type,
              row.counterAccountId,
              totalFils,
              row.lines.map((line) => ({
                accountId: line.accountId,
                branchId: line.branchId,
                description: line.description,
                amountFils: decimalToFils(line.amount),
              })),
              `Void ${LABEL[row.type]} ${row.number}`,
            );
            const flippedLines = originalLines.map((line) => ({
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
        const removed = await tx.transaction.deleteMany({
          where: { id, companyId, status: 'DRAFT' },
        });
        if (removed.count === 0) {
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
  };
}

export type TransactionsService = ReturnType<typeof createTransactionsService>;
