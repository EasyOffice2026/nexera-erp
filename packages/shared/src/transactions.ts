import { z } from 'zod';
import { amountSchema } from './money';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const contactKinds = ['CUSTOMER', 'SUPPLIER', 'BOTH'] as const;
export type ContactKind = (typeof contactKinds)[number];

export const transactionTypes = [
  'SALES_INVOICE',
  'SALES_CREDIT_NOTE',
  'SUPPLIER_BILL',
  'SUPPLIER_CREDIT_NOTE',
  'EXPENSE',
  'CUSTOMER_PAYMENT',
  'SUPPLIER_PAYMENT',
] as const;
export type TransactionType = (typeof transactionTypes)[number];

export const transactionStatuses = ['DRAFT', 'POSTED', 'PAID', 'VOID'] as const;
export type TransactionStatus = (typeof transactionStatuses)[number];

export const contactInputSchema = z.object({
  kind: z.enum(contactKinds).default('CUSTOMER'),
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().max(200).default(''),
  phone: z.string().trim().max(60).default(''),
  taxNumber: z.string().trim().max(80).default(''),
});
export type ContactInput = z.infer<typeof contactInputSchema>;

export interface Contact {
  id: string;
  companyId: string;
  kind: ContactKind;
  name: string;
  email: string;
  phone: string;
  taxNumber: string;
  isActive: boolean;
}

export const transactionLineInputSchema = z.object({
  accountId: z.string().uuid(),
  branchId: z.string().uuid().nullable().default(null),
  description: z.string().trim().max(300).default(''),
  amount: amountSchema,
});
export type TransactionLineInput = z.infer<typeof transactionLineInputSchema>;

export const transactionInputSchema = z.object({
  type: z.enum(transactionTypes),
  number: z.string().trim().max(60).optional(),
  date: isoDate,
  dueDate: isoDate.nullable().optional(),
  contactId: z.string().uuid().nullable().default(null),
  counterAccountId: z.string().uuid(),
  reference: z.string().trim().max(100).default(''),
  notes: z.string().trim().max(500).default(''),
  appliedToId: z.string().uuid().nullable().default(null),
  post: z.boolean().default(true),
  lines: z.array(transactionLineInputSchema).min(1).max(200),
});
export type TransactionInput = z.infer<typeof transactionInputSchema>;

export const transactionsQuerySchema = z.object({
  type: z.enum(transactionTypes).optional(),
  status: z.enum(transactionStatuses).optional(),
  contactId: z.string().uuid().optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export type TransactionsQuery = z.infer<typeof transactionsQuerySchema>;

export interface TransactionLine {
  id: string;
  lineNo: number;
  accountId: string;
  accountCode: string;
  branchId: string | null;
  description: string;
  amount: string;
}

export interface Transaction {
  id: string;
  companyId: string;
  type: TransactionType;
  status: TransactionStatus;
  number: string;
  date: string;
  dueDate: string | null;
  contactId: string | null;
  contactName: string | null;
  counterAccountId: string;
  counterAccountCode: string;
  reference: string;
  notes: string;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  journalEntryId: string | null;
  journalNumber: number | null;
  appliedToId: string | null;
  appliedToNumber: string | null;
  lines: TransactionLine[];
}
