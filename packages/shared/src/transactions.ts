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
  'ESTIMATE',
  'PURCHASE_ORDER',
] as const;
export type TransactionType = (typeof transactionTypes)[number];

export const transactionStatuses = ['DRAFT', 'POSTED', 'PAID', 'VOID', 'CONVERTED'] as const;
export type TransactionStatus = (typeof transactionStatuses)[number];

export const recurrenceFrequencies = ['WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'] as const;
export type RecurrenceFrequency = (typeof recurrenceFrequencies)[number];

export const recurringTransactionTypes = ['SALES_INVOICE', 'SUPPLIER_BILL', 'EXPENSE'] as const;
export type RecurringTransactionType = (typeof recurringTransactionTypes)[number];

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

export const taxRateInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  // Percentage 0..100 with up to 3 decimals, e.g. 5 or 15.
  rate: z.coerce.number().min(0).max(100),
  accountId: z.string().uuid(),
  isActive: z.boolean().default(true),
});
export type TaxRateInput = z.infer<typeof taxRateInputSchema>;

export interface TaxRate {
  id: string;
  companyId: string;
  name: string;
  rate: string;
  accountId: string;
  accountCode: string;
  isActive: boolean;
}

export const transactionLineInputSchema = z.object({
  accountId: z.string().uuid(),
  branchId: z.string().uuid().nullable().default(null),
  taxRateId: z.string().uuid().nullable().default(null),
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

export const convertTransactionInputSchema = z.object({
  date: isoDate.optional(),
  dueDate: isoDate.nullable().optional(),
  post: z.boolean().default(true),
});
export type ConvertTransactionInput = z.infer<typeof convertTransactionInputSchema>;

export interface TransactionLine {
  id: string;
  lineNo: number;
  accountId: string;
  accountCode: string;
  branchId: string | null;
  taxRateId: string | null;
  taxRateName: string | null;
  taxAmount: string;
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
  subtotalAmount: string;
  taxAmount: string;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  journalEntryId: string | null;
  journalNumber: number | null;
  appliedToId: string | null;
  appliedToNumber: string | null;
  convertedFromId: string | null;
  convertedFromNumber: string | null;
  lines: TransactionLine[];
}

export const recurringTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(160),
  type: z.enum(recurringTransactionTypes),
  frequency: z.enum(recurrenceFrequencies).default('MONTHLY'),
  nextRunDate: isoDate,
  endDate: isoDate.nullable().optional(),
  autoPost: z.boolean().default(false),
  contactId: z.string().uuid().nullable().default(null),
  counterAccountId: z.string().uuid(),
  reference: z.string().trim().max(100).default(''),
  notes: z.string().trim().max(500).default(''),
  lines: z.array(transactionLineInputSchema).min(1).max(200),
  isActive: z.boolean().default(true),
});
export type RecurringTemplateInput = z.infer<typeof recurringTemplateInputSchema>;

export interface RecurringTemplate {
  id: string;
  companyId: string;
  name: string;
  type: RecurringTransactionType;
  frequency: RecurrenceFrequency;
  nextRunDate: string;
  endDate: string | null;
  autoPost: boolean;
  contactId: string | null;
  contactName: string | null;
  counterAccountId: string;
  counterAccountCode: string;
  reference: string;
  notes: string;
  lines: TransactionLineInput[];
  isActive: boolean;
  lastRunAt: string | null;
}

export const contactStatementQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  perspective: z.enum(['CUSTOMER', 'SUPPLIER']).optional(),
});
export type ContactStatementQuery = z.infer<typeof contactStatementQuerySchema>;

export interface ContactStatementRow {
  id: string;
  date: string;
  dueDate: string | null;
  type: TransactionType;
  number: string;
  reference: string;
  status: TransactionStatus;
  amount: string;
  signedAmount: string;
  runningBalance: string;
}

export interface ContactStatementAging {
  current: string;
  days1to30: string;
  days31to60: string;
  days61to90: string;
  over90: string;
}

export interface ContactStatement {
  contact: Contact;
  perspective: 'CUSTOMER' | 'SUPPLIER';
  from: string;
  to: string;
  openingBalance: string;
  closingBalance: string;
  aging: ContactStatementAging;
  rows: ContactStatementRow[];
}
