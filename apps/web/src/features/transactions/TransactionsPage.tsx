import {
  fromFils,
  toFils,
  type Account,
  type Contact,
  type ContactKind,
  type Page,
  type TaxRate,
  type Transaction,
  type TransactionStatus,
  type TransactionType,
} from '@nexera/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useAccounts, useBranches, useCompanyId, useName } from '../../app/company';
import { AccountPicker } from '../../components/AccountPicker';
import {
  Amount,
  buttonClass,
  Card,
  dangerButtonClass,
  ErrorText,
  Field,
  inputClass,
  Loading,
  numClass,
  PageHeader,
  secondaryButtonClass,
  tableClass,
  tdClass,
  thClass,
} from '../../components/ui';
import { request } from '../../lib/api';
import { filsOrZero, query, today } from '../../lib/format';
import { useCan } from '../auth/auth-context';
import { ContactStatementView, RecurringPanel, TaxRatesPanel } from './TransactionsExtras';

type ViewTab = 'all' | 'sales' | 'bills' | 'contacts' | 'recurring' | 'tax';

interface LineDraft {
  key: number;
  accountId: string;
  branchId: string;
  taxRateId: string;
  description: string;
  amount: string;
}

let nextLineKey = 1;
const emptyLine = (accountId = '', amount = '', description = ''): LineDraft => ({
  key: nextLineKey++,
  accountId,
  branchId: '',
  taxRateId: '',
  description,
  amount,
});

const SALES_TYPES: TransactionType[] = [
  'ESTIMATE',
  'SALES_INVOICE',
  'SALES_CREDIT_NOTE',
  'CUSTOMER_PAYMENT',
];
const BILL_TYPES: TransactionType[] = [
  'PURCHASE_ORDER',
  'SUPPLIER_BILL',
  'SUPPLIER_CREDIT_NOTE',
  'EXPENSE',
  'SUPPLIER_PAYMENT',
];

function defaultReceivableAccount(accounts: readonly Account[]): string {
  const receivables = accounts.filter((a) => a.subtype === 'receivable');
  return (
    receivables.find((a) => a.code === '1260')?.id ??
    receivables.find((a) => /customer|corporate|trade/i.test(a.name.en))?.id ??
    receivables[0]?.id ??
    accounts.find((a) => a.code.startsWith('12'))?.id ??
    ''
  );
}

function defaultCounterAccount(type: TransactionType, accounts: readonly Account[]): string {
  const bySubtype = (sub: string) => accounts.find((a) => a.subtype === sub)?.id;
  if (type === 'SALES_INVOICE' || type === 'SALES_CREDIT_NOTE' || type === 'ESTIMATE') {
    return defaultReceivableAccount(accounts);
  }
  if (type === 'SUPPLIER_BILL' || type === 'SUPPLIER_CREDIT_NOTE' || type === 'PURCHASE_ORDER') {
    return bySubtype('payable') ?? accounts.find((a) => a.code.startsWith('21'))?.id ?? '';
  }
  return bySubtype('bank') ?? bySubtype('cash') ?? '';
}

function defaultLineAccount(type: TransactionType, accounts: readonly Account[]): string {
  const bySubtype = (sub: string) => accounts.find((a) => a.subtype === sub)?.id;
  if (type === 'CUSTOMER_PAYMENT') {
    return defaultReceivableAccount(accounts);
  }
  if (type === 'SUPPLIER_PAYMENT') {
    return bySubtype('payable') ?? accounts.find((a) => a.code.startsWith('21'))?.id ?? '';
  }
  return '';
}

function contactKindFor(type: TransactionType): ContactKind | null {
  if (SALES_TYPES.includes(type)) return 'CUSTOMER';
  if (BILL_TYPES.includes(type)) return 'SUPPLIER';
  return null;
}

function statusBadgeClass(status: TransactionStatus): string {
  switch (status) {
    case 'PAID':
      return 'bg-emerald-50 text-emerald-700';
    case 'CONVERTED':
      return 'bg-purple-50 text-purple-700';
    case 'POSTED':
      return 'bg-blue-50 text-blue-700';
    case 'VOID':
      return 'bg-slate-100 text-slate-500 line-through';
    default:
      return 'bg-amber-50 text-amber-700';
  }
}

function QuickCreateMenu({
  companyId,
  onPickType,
  onAddContact,
}: {
  companyId: string;
  onPickType: (type: TransactionType) => void;
  onAddContact: (kind: ContactKind) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  const itemClass =
    'block w-full rounded px-2.5 py-1.5 text-start text-sm text-slate-700 hover:bg-slate-100';

  return (
    <div ref={menuRef} className="relative">
      <button type="button" className={buttonClass} onClick={() => setOpen((v) => !v)}>
        + {t('transactions.new')}
      </button>
      {open && (
        <div className="absolute end-0 z-30 mt-2 grid w-[34rem] max-w-[92vw] grid-cols-1 gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-xl sm:grid-cols-3">
          <div>
            <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              {t('transactions.groupCustomers')}
            </h3>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('SALES_INVOICE');
              }}
            >
              {t('transactions.types.SALES_INVOICE')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('CUSTOMER_PAYMENT');
              }}
            >
              {t('transactions.types.CUSTOMER_PAYMENT')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('ESTIMATE');
              }}
            >
              {t('transactions.types.ESTIMATE')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('SALES_CREDIT_NOTE');
              }}
            >
              {t('transactions.types.SALES_CREDIT_NOTE')}
            </button>
            <button
              type="button"
              className={`${itemClass} mt-1 border-t border-slate-100 pt-2 text-slate-500`}
              onClick={() => {
                setOpen(false);
                onAddContact('CUSTOMER');
              }}
            >
              + {t('transactions.addCustomer')}
            </button>
          </div>
          <div>
            <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              {t('transactions.groupSuppliers')}
            </h3>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('SUPPLIER_BILL');
              }}
            >
              {t('transactions.types.SUPPLIER_BILL')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('SUPPLIER_PAYMENT');
              }}
            >
              {t('transactions.types.SUPPLIER_PAYMENT')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('SUPPLIER_CREDIT_NOTE');
              }}
            >
              {t('transactions.types.SUPPLIER_CREDIT_NOTE')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('PURCHASE_ORDER');
              }}
            >
              {t('transactions.types.PURCHASE_ORDER')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                onPickType('EXPENSE');
              }}
            >
              {t('transactions.types.EXPENSE')}
            </button>
            <button
              type="button"
              className={`${itemClass} mt-1 border-t border-slate-100 pt-2 text-slate-500`}
              onClick={() => {
                setOpen(false);
                onAddContact('SUPPLIER');
              }}
            >
              + {t('transactions.addSupplier')}
            </button>
          </div>
          <div>
            <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              {t('transactions.groupOther')}
            </h3>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                void navigate(`/c/${companyId}/journals/new`);
              }}
            >
              {t('transactions.journalEntry')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => {
                setOpen(false);
                void navigate(`/c/${companyId}/bank`);
              }}
            >
              {t('transactions.bankMatching')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function TransactionForm({
  type,
  applyTarget,
  accounts,
  contacts,
  taxRates,
  openDocuments,
  onClose,
  onSaved,
}: {
  type: TransactionType;
  applyTarget: Transaction | null;
  accounts: readonly Account[];
  contacts: readonly Contact[];
  taxRates: readonly TaxRate[];
  openDocuments: readonly Transaction[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const companyId = useCompanyId();
  const canPost = useCan('journals.post');
  const branches = useBranches(companyId);
  const name = useName();

  const [number, setNumber] = useState('');
  const [date, setDate] = useState(today());
  const [dueDate, setDueDate] = useState('');
  const [contactId, setContactId] = useState(applyTarget?.contactId ?? '');
  const [counterAccountId, setCounterAccountId] = useState(() =>
    defaultCounterAccount(type, accounts),
  );
  const [appliedToId, setAppliedToId] = useState(applyTarget?.id ?? '');
  const [reference, setReference] = useState(applyTarget ? applyTarget.number : '');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<LineDraft[]>(() => {
    const initialLineAcc = applyTarget?.counterAccountId ?? defaultLineAccount(type, accounts);
    return [emptyLine(initialLineAcc, applyTarget?.balanceDue ?? '', '')];
  });

  const expectedKind = contactKindFor(type);
  const filteredContacts = useMemo(
    () =>
      expectedKind
        ? contacts.filter((c) => c.kind === expectedKind || c.kind === 'BOTH')
        : contacts,
    [contacts, expectedKind],
  );

  const canApply =
    type === 'CUSTOMER_PAYMENT' ||
    type === 'SALES_CREDIT_NOTE' ||
    type === 'SUPPLIER_PAYMENT' ||
    type === 'SUPPLIER_CREDIT_NOTE';
  const targetType: TransactionType | null =
    type === 'CUSTOMER_PAYMENT' || type === 'SALES_CREDIT_NOTE'
      ? 'SALES_INVOICE'
      : type === 'SUPPLIER_PAYMENT' || type === 'SUPPLIER_CREDIT_NOTE'
        ? 'SUPPLIER_BILL'
        : null;
  const applicableDocs = useMemo(
    () =>
      targetType
        ? openDocuments.filter(
            (doc) =>
              doc.type === targetType &&
              doc.status === 'POSTED' &&
              (!contactId || doc.contactId === contactId),
          )
        : [],
    [openDocuments, targetType, contactId],
  );

  const lineAccounts = useMemo(
    () => accounts.filter((a) => a.id !== counterAccountId),
    [accounts, counterAccountId],
  );

  const allowsTax = type !== 'CUSTOMER_PAYMENT' && type !== 'SUPPLIER_PAYMENT';
  const activeTaxRates = useMemo(() => taxRates.filter((r) => r.isActive), [taxRates]);
  const taxRateById = useMemo(
    () => new Map(activeTaxRates.map((r) => [r.id, r])),
    [activeTaxRates],
  );

  const subtotalFils = lines.reduce((sum, row) => sum + filsOrZero(row.amount), 0n);
  const taxFils = allowsTax
    ? lines.reduce((sum, row) => {
        const rate = row.taxRateId ? taxRateById.get(row.taxRateId) : undefined;
        if (!rate) return sum;
        const milliPct = BigInt(Math.round(Number(rate.rate) * 1000));
        const amt = filsOrZero(row.amount);
        return sum + (amt > 0n && milliPct > 0n ? (amt * milliPct + 50_000n) / 100_000n : 0n);
      }, 0n)
    : 0n;
  const totalFils = subtotalFils + taxFils;

  const submit = useMutation({
    mutationFn: (post: boolean) =>
      request<Transaction>(`/companies/${companyId}/transactions`, {
        method: 'POST',
        body: {
          type,
          ...(number.trim() ? { number: number.trim() } : {}),
          date,
          dueDate: dueDate || null,
          contactId: contactId || null,
          counterAccountId,
          reference,
          notes,
          appliedToId: appliedToId || null,
          post,
          lines: lines
            .filter((row) => row.accountId || filsOrZero(row.amount) > 0n)
            .map((row) => ({
              accountId: row.accountId,
              branchId: row.branchId || null,
              taxRateId: allowsTax && row.taxRateId ? row.taxRateId : null,
              description: row.description,
              amount: row.amount.trim() || '0',
            })),
        },
      }),
    onSuccess: () => onSaved(),
  });

  function updateLine(key: number, patch: Partial<LineDraft>) {
    setLines((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function handleSelectApplyDoc(docId: string) {
    setAppliedToId(docId);
    const doc = openDocuments.find((row) => row.id === docId);
    if (!doc) return;
    if (doc.contactId) setContactId(doc.contactId);
    setReference(doc.number);
    const isPayment = type === 'CUSTOMER_PAYMENT' || type === 'SUPPLIER_PAYMENT';
    if (isPayment) {
      setLines([emptyLine(doc.counterAccountId, doc.balanceDue, `${doc.number}`)]);
    } else {
      setCounterAccountId(doc.counterAccountId);
      if (doc.lines.length === 0) {
        setLines([emptyLine('', doc.balanceDue, `${doc.number}`)]);
      } else {
        const targetFils = toFils(doc.balanceDue);
        const docTotalFils = toFils(doc.totalAmount);
        const docSubtotalFils = doc.lines.reduce((sum, line) => sum + toFils(line.amount), 0n);
        const netTargetFils =
          targetFils >= docTotalFils || docTotalFils <= 0n
            ? docSubtotalFils
            : (docSubtotalFils * targetFils) / docTotalFils;
        const shares = doc.lines.map((line) => {
          const lineFils = toFils(line.amount);
          if (netTargetFils >= docSubtotalFils || docSubtotalFils <= 0n) {
            return { line, lineFils, allocated: lineFils, remainder: 0n };
          }
          const numer = lineFils * netTargetFils;
          return {
            line,
            lineFils,
            allocated: numer / docSubtotalFils,
            remainder: numer % docSubtotalFils,
          };
        });
        let leftover = netTargetFils - shares.reduce((sum, s) => sum + s.allocated, 0n);
        if (leftover > 0n) {
          const ranked = shares
            .map((s, idx) => ({ idx, remainder: s.remainder }))
            .sort((a, b) => (b.remainder > a.remainder ? 1 : b.remainder < a.remainder ? -1 : 0));
          for (const { idx } of ranked) {
            if (leftover <= 0n) break;
            const share = shares[idx]!;
            if (share.allocated < share.lineFils) {
              share.allocated += 1n;
              leftover -= 1n;
            }
          }
        }
        const creditLines = shares
          .filter((s) => s.allocated > 0n)
          .map((s) => ({
            ...emptyLine(s.line.accountId, fromFils(s.allocated), s.line.description || doc.number),
            branchId: s.line.branchId ?? '',
            taxRateId: s.line.taxRateId ?? '',
          }));
        setLines(
          creditLines.length > 0 ? creditLines : [emptyLine('', doc.balanceDue, `${doc.number}`)],
        );
      }
    }
  }

  const counterLabelKey =
    type === 'SALES_INVOICE' || type === 'SALES_CREDIT_NOTE'
      ? 'transactions.receivableAccount'
      : type === 'SUPPLIER_BILL' || type === 'SUPPLIER_CREDIT_NOTE'
        ? 'transactions.payableAccount'
        : 'transactions.paymentAccount';

  return (
    <Card className="mb-4 border border-slate-200 p-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-slate-900">
          {t(`transactions.types.${type}`)}
        </h2>
        <button type="button" className={secondaryButtonClass} onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Field
          label={
            expectedKind === 'SUPPLIER' ? t('transactions.supplier') : t('transactions.customer')
          }
        >
          <select
            className={inputClass}
            value={contactId}
            onChange={(e) => {
              const next = e.target.value;
              setContactId(next);
              if (appliedToId) {
                const current = openDocuments.find((doc) => doc.id === appliedToId);
                if (current && next && current.contactId && current.contactId !== next) {
                  setAppliedToId('');
                }
              }
            }}
          >
            <option value="">{t('transactions.noContact')}</option>
            {filteredContacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>

        <Field label={t(counterLabelKey)}>
          <AccountPicker
            accounts={accounts}
            required
            value={counterAccountId}
            onChange={setCounterAccountId}
            placeholder={t('bank.chooseAccount')}
          />
        </Field>

        <Field label={t('transactions.number')}>
          <input
            className={inputClass}
            placeholder={t('transactions.autoNumber')}
            value={number}
            onChange={(e) => setNumber(e.target.value)}
          />
        </Field>

        <Field label={t('common.date')}>
          <input
            type="date"
            required
            className={inputClass}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </Field>

        {(type === 'SALES_INVOICE' || type === 'SUPPLIER_BILL') && (
          <Field label={t('transactions.dueDate')}>
            <input
              type="date"
              className={inputClass}
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </Field>
        )}

        {canApply && (
          <Field label={t('transactions.applyTo')}>
            <select
              className={inputClass}
              value={appliedToId}
              onChange={(e) => handleSelectApplyDoc(e.target.value)}
            >
              <option value="">{t('transactions.applyToNone')}</option>
              {applicableDocs.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.number} · {doc.contactName ?? '—'} ({doc.balanceDue})
                </option>
              ))}
            </select>
          </Field>
        )}

        <Field label={t('common.reference')}>
          <input
            className={inputClass}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        </Field>

        <Field label={t('transactions.notes')} className="md:col-span-2">
          <input className={inputClass} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>

      <div className="mt-4 overflow-x-auto">
        <table className={tableClass}>
          <thead>
            <tr>
              <th className={thClass}>{t('journals.account')}</th>
              <th className={thClass}>{t('common.branch')}</th>
              {allowsTax && <th className={thClass}>{t('transactions.taxRate')}</th>}
              <th className={thClass}>{t('common.description')}</th>
              <th className={`${thClass} w-36 text-end`}>{t('journals.amount')}</th>
              <th className={thClass} />
            </tr>
          </thead>
          <tbody>
            {lines.map((row) => (
              <tr key={row.key}>
                <td className={`${tdClass} min-w-[15rem]`}>
                  <AccountPicker
                    accounts={lineAccounts}
                    value={row.accountId}
                    onChange={(accountId) => updateLine(row.key, { accountId })}
                    placeholder={t('bank.chooseAccount')}
                    className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm focus:ring-2 focus:ring-slate-400 focus:outline-none"
                  />
                </td>
                <td className={tdClass}>
                  <select
                    className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm"
                    value={row.branchId}
                    onChange={(e) => updateLine(row.key, { branchId: e.target.value })}
                  >
                    <option value="">{t('bank.noBranch')}</option>
                    {(branches.data ?? []).map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.code} · {name(b.name)}
                      </option>
                    ))}
                  </select>
                </td>
                {allowsTax && (
                  <td className={tdClass}>
                    <select
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm"
                      value={row.taxRateId}
                      onChange={(e) => updateLine(row.key, { taxRateId: e.target.value })}
                    >
                      <option value="">{t('transactions.noTax')}</option>
                      {activeTaxRates.map((tr) => (
                        <option key={tr.id} value={tr.id}>
                          {tr.name} ({tr.rate}%)
                        </option>
                      ))}
                    </select>
                  </td>
                )}
                <td className={tdClass}>
                  <input
                    className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm"
                    value={row.description}
                    onChange={(e) => updateLine(row.key, { description: e.target.value })}
                  />
                </td>
                <td className={tdClass}>
                  <input
                    dir="ltr"
                    className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-end text-sm tabular-nums"
                    placeholder="0.000"
                    value={row.amount}
                    onChange={(e) => updateLine(row.key, { amount: e.target.value })}
                  />
                </td>
                <td className={tdClass}>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      className="text-xs text-slate-400 hover:text-red-600"
                      onClick={() => setLines((rows) => rows.filter((r) => r.key !== row.key))}
                    >
                      ×
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          className={secondaryButtonClass}
          onClick={() => setLines((rows) => [...rows, emptyLine()])}
        >
          + {t('journals.addLine')}
        </button>
        <div className="flex flex-wrap items-center gap-4">
          {taxFils > 0n && (
            <div className="text-xs text-slate-600">
              {t('transactions.subtotal')}:{' '}
              <Amount value={(Number(subtotalFils) / 1000).toFixed(3)} /> · {t('transactions.tax')}:{' '}
              <Amount value={(Number(taxFils) / 1000).toFixed(3)} />
            </div>
          )}
          <div className="text-sm font-medium text-slate-700">
            {t('common.total')}: <Amount value={(Number(totalFils) / 1000).toFixed(3)} />
          </div>
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={submit.isPending || !counterAccountId || totalFils <= 0n}
            onClick={() => submit.mutate(false)}
          >
            {t('journals.saveDraft')}
          </button>
          {canPost && (
            <button
              type="button"
              className={buttonClass}
              disabled={submit.isPending || !counterAccountId || totalFils <= 0n}
              onClick={() => submit.mutate(true)}
            >
              {t('transactions.saveAndPost')}
            </button>
          )}
        </div>
      </div>

      <div className="mt-3">
        <ErrorText error={submit.error} />
      </div>
    </Card>
  );
}

function ContactsPanel({
  contacts,
  initialKind,
  onChanged,
}: {
  contacts: readonly Contact[];
  initialKind: ContactKind | null;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const companyId = useCompanyId();
  const canWrite = useCan('journals.write');
  const [statementContact, setStatementContact] = useState<Contact | null>(null);
  const [form, setForm] = useState<{
    kind: ContactKind;
    name: string;
    email: string;
    phone: string;
    taxNumber: string;
  }>({
    kind: initialKind ?? 'CUSTOMER',
    name: '',
    email: '',
    phone: '',
    taxNumber: '',
  });

  const create = useMutation({
    mutationFn: () =>
      request<Contact>(`/companies/${companyId}/transactions/contacts`, {
        method: 'POST',
        body: form,
      }),
    onSuccess: () => {
      setForm({ kind: form.kind, name: '', email: '', phone: '', taxNumber: '' });
      onChanged();
    },
  });

  const remove = useMutation({
    mutationFn: (contactId: string) =>
      request<void>(`/companies/${companyId}/transactions/contacts/${contactId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => onChanged(),
  });

  return (
    <div className="space-y-4">
      {statementContact && (
        <ContactStatementView
          contact={statementContact}
          onClose={() => setStatementContact(null)}
        />
      )}
      {canWrite && (
        <Card className="p-4">
          <h2 className="mb-3 font-semibold">{t('transactions.newContact')}</h2>
          <form
            className="grid grid-cols-1 gap-3 md:grid-cols-5"
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate();
            }}
          >
            <Field label={t('transactions.contactKind')}>
              <select
                className={inputClass}
                value={form.kind}
                onChange={(e) => setForm({ ...form, kind: e.target.value as ContactKind })}
              >
                <option value="CUSTOMER">{t('transactions.kinds.CUSTOMER')}</option>
                <option value="SUPPLIER">{t('transactions.kinds.SUPPLIER')}</option>
                <option value="BOTH">{t('transactions.kinds.BOTH')}</option>
              </select>
            </Field>
            <Field label={t('common.name')}>
              <input
                required
                className={inputClass}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </Field>
            <Field label={t('auth.email')}>
              <input
                className={inputClass}
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
              />
            </Field>
            <Field label={t('transactions.phone')}>
              <input
                className={inputClass}
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
              />
            </Field>
            <div className="flex items-end">
              <button type="submit" className={`${buttonClass} w-full`} disabled={create.isPending}>
                {t('common.add')}
              </button>
            </div>
          </form>
          <div className="mt-2">
            <ErrorText error={create.error} />
          </div>
        </Card>
      )}

      <Card className="overflow-x-auto p-0">
        <div className="p-3">
          <ErrorText error={remove.error} />
        </div>
        <table className={tableClass}>
          <thead>
            <tr>
              <th className={thClass}>{t('common.name')}</th>
              <th className={thClass}>{t('transactions.contactKind')}</th>
              <th className={thClass}>{t('auth.email')}</th>
              <th className={thClass}>{t('transactions.phone')}</th>
              <th className={thClass} />
            </tr>
          </thead>
          <tbody>
            {contacts.length === 0 ? (
              <tr>
                <td colSpan={5} className="p-6 text-center text-sm text-slate-400">
                  {t('transactions.emptyContacts')}
                </td>
              </tr>
            ) : (
              contacts.map((c) => (
                <tr key={c.id}>
                  <td className={`${tdClass} font-medium text-slate-900`}>{c.name}</td>
                  <td className={tdClass}>{t(`transactions.kinds.${c.kind}`)}</td>
                  <td className={tdClass}>{c.email || '—'}</td>
                  <td className={tdClass}>{c.phone || '—'}</td>
                  <td className={`${tdClass} text-end`}>
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        className={secondaryButtonClass}
                        onClick={() => setStatementContact(c)}
                      >
                        {t('transactions.statement')}
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          className={dangerButtonClass}
                          disabled={remove.isPending}
                          onClick={() => {
                            if (window.confirm(t('transactions.confirmDeleteContact'))) {
                              remove.mutate(c.id);
                            }
                          }}
                        >
                          {t('common.delete')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

export function TransactionsPage() {
  const { t } = useTranslation();
  const companyId = useCompanyId();
  const canWrite = useCan('journals.write');
  const canPost = useCan('journals.post');
  const client = useQueryClient();
  const accountsQuery = useAccounts(companyId);
  const branchesQuery = useBranches(companyId);
  const [searchParams, setSearchParams] = useSearchParams();

  const tabParam = searchParams.get('tab');
  const tab: ViewTab =
    tabParam === 'sales' ||
    tabParam === 'bills' ||
    tabParam === 'contacts' ||
    tabParam === 'recurring' ||
    tabParam === 'tax'
      ? tabParam
      : 'all';

  function setTab(next: ViewTab) {
    const params = new URLSearchParams(searchParams);
    if (next === 'all') params.delete('tab');
    else params.set('tab', next);
    setSearchParams(params, { replace: true });
  }

  const [typeFilter, setTypeFilter] = useState<TransactionType | ''>('');
  const [statusFilter, setStatusFilter] = useState<TransactionStatus | ''>('');
  const [creatingType, setCreatingType] = useState<TransactionType | null>(null);
  const [applyTarget, setApplyTarget] = useState<Transaction | null>(null);
  const [newContactKind, setNewContactKind] = useState<ContactKind | null>(null);

  const newParam = searchParams.get('new');
  const urlCreatingType: TransactionType | null =
    newParam &&
    [
      'ESTIMATE',
      'SALES_INVOICE',
      'SALES_CREDIT_NOTE',
      'PURCHASE_ORDER',
      'SUPPLIER_BILL',
      'SUPPLIER_CREDIT_NOTE',
      'EXPENSE',
      'CUSTOMER_PAYMENT',
      'SUPPLIER_PAYMENT',
    ].includes(newParam)
      ? (newParam as TransactionType)
      : null;
  const activeCreatingType = urlCreatingType ?? creatingType;
  const activeApplyTarget = urlCreatingType ? null : applyTarget;

  function openCreateForm(nextType: TransactionType, target: Transaction | null = null) {
    setApplyTarget(target);
    setCreatingType(nextType);
    if (searchParams.has('new')) {
      const params = new URLSearchParams(searchParams);
      params.delete('new');
      setSearchParams(params, { replace: true });
    }
  }

  function closeCreateForm() {
    setCreatingType(null);
    setApplyTarget(null);
    if (searchParams.has('new')) {
      const params = new URLSearchParams(searchParams);
      params.delete('new');
      setSearchParams(params, { replace: true });
    }
  }

  const postableAccounts = useMemo(
    () =>
      (accountsQuery.data ?? [])
        .filter((a) => a.isPostable && a.isActive)
        .sort((a, b) => a.code.localeCompare(b.code)),
    [accountsQuery.data],
  );

  const contactsQuery = useQuery({
    queryKey: ['transactions-contacts', companyId],
    queryFn: () => request<Contact[]>(`/companies/${companyId}/transactions/contacts`),
  });

  const taxRatesQuery = useQuery({
    queryKey: ['transactions-tax-rates', companyId],
    queryFn: () => request<TaxRate[]>(`/companies/${companyId}/transactions/tax-rates`),
  });

  const listQuery = useQuery({
    queryKey: ['transactions', companyId, typeFilter, statusFilter],
    queryFn: () =>
      request<Page<Transaction>>(
        `/companies/${companyId}/transactions${query({
          type: typeFilter || undefined,
          status: statusFilter || undefined,
          pageSize: 100,
        })}`,
      ),
  });

  const invalidate = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['transactions', companyId] }),
      client.invalidateQueries({ queryKey: ['transactions-contacts', companyId] }),
      client.invalidateQueries({ queryKey: ['transactions-tax-rates', companyId] }),
      client.invalidateQueries({ queryKey: ['journals', companyId] }),
    ]);
  };

  const convertTx = useMutation({
    mutationFn: (id: string) =>
      request<Transaction>(`/companies/${companyId}/transactions/${id}/convert`, {
        method: 'POST',
        body: { post: canPost },
      }),
    onSuccess: invalidate,
  });

  const postDraft = useMutation({
    mutationFn: (id: string) =>
      request<Transaction>(`/companies/${companyId}/transactions/${id}/post`, { method: 'POST' }),
    onSuccess: invalidate,
  });

  const voidTx = useMutation({
    mutationFn: (id: string) =>
      request<Transaction>(`/companies/${companyId}/transactions/${id}/void`, { method: 'POST' }),
    onSuccess: invalidate,
  });

  const deleteDraft = useMutation({
    mutationFn: (id: string) =>
      request<void>(`/companies/${companyId}/transactions/${id}`, { method: 'DELETE' }),
    onSuccess: invalidate,
  });

  const items = useMemo(() => {
    const all = listQuery.data?.items ?? [];
    if (tab === 'sales') return all.filter((row) => SALES_TYPES.includes(row.type));
    if (tab === 'bills') return all.filter((row) => BILL_TYPES.includes(row.type));
    return all;
  }, [listQuery.data, tab]);

  const openDocuments = useMemo(
    () => (listQuery.data?.items ?? []).filter((row) => row.status === 'POSTED'),
    [listQuery.data],
  );

  return (
    <div>
      <PageHeader title={t('transactions.title')}>
        {canWrite && (
          <QuickCreateMenu
            companyId={companyId}
            onPickType={(nextType) => {
              openCreateForm(nextType);
              if (tab === 'contacts') setTab('all');
            }}
            onAddContact={(kind) => {
              closeCreateForm();
              setNewContactKind(kind);
              const params = new URLSearchParams(searchParams);
              params.delete('new');
              params.set('tab', 'contacts');
              setSearchParams(params, { replace: true });
            }}
          />
        )}
      </PageHeader>

      <div className="mb-4 flex flex-wrap gap-1">
        {(['all', 'sales', 'bills', 'contacts', 'recurring', 'tax'] as const).map((key) => (
          <button
            key={key}
            type="button"
            className={`rounded-md px-3 py-1.5 text-sm ${
              tab === key ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 hover:bg-slate-200'
            }`}
            onClick={() => setTab(key)}
          >
            {t(`transactions.tabs.${key}`)}
          </button>
        ))}
      </div>

      {activeCreatingType && (
        <TransactionForm
          key={`${activeCreatingType}-${activeApplyTarget?.id ?? 'new'}`}
          type={activeCreatingType}
          applyTarget={activeApplyTarget}
          accounts={postableAccounts}
          contacts={contactsQuery.data ?? []}
          taxRates={taxRatesQuery.data ?? []}
          openDocuments={openDocuments}
          onClose={closeCreateForm}
          onSaved={() => {
            closeCreateForm();
            void invalidate();
          }}
        />
      )}

      {tab === 'contacts' ? (
        <ContactsPanel
          contacts={contactsQuery.data ?? []}
          initialKind={newContactKind}
          onChanged={() => void invalidate()}
        />
      ) : tab === 'recurring' ? (
        <RecurringPanel
          accounts={postableAccounts}
          branches={branchesQuery.data ?? []}
          contacts={contactsQuery.data ?? []}
          taxRates={taxRatesQuery.data ?? []}
          onGenerated={() => void invalidate()}
        />
      ) : tab === 'tax' ? (
        <TaxRatesPanel
          accounts={postableAccounts}
          taxRates={taxRatesQuery.data ?? []}
          onChanged={() => void invalidate()}
        />
      ) : (
        <Card className="overflow-x-auto p-0">
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 p-3">
            <select
              aria-label={t('transactions.filterType')}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value as TransactionType | '')}
            >
              <option value="">{t('transactions.allTypes')}</option>
              {(
                [
                  'ESTIMATE',
                  'SALES_INVOICE',
                  'SALES_CREDIT_NOTE',
                  'CUSTOMER_PAYMENT',
                  'PURCHASE_ORDER',
                  'SUPPLIER_BILL',
                  'SUPPLIER_CREDIT_NOTE',
                  'EXPENSE',
                  'SUPPLIER_PAYMENT',
                ] as const
              ).map((type) => (
                <option key={type} value={type}>
                  {t(`transactions.types.${type}`)}
                </option>
              ))}
            </select>
            <select
              aria-label={t('transactions.filterStatus')}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as TransactionStatus | '')}
            >
              <option value="">{t('transactions.allStatuses')}</option>
              {(['DRAFT', 'POSTED', 'PAID', 'CONVERTED', 'VOID'] as const).map((status) => (
                <option key={status} value={status}>
                  {t(`transactions.statuses.${status}`)}
                </option>
              ))}
            </select>
          </div>

          {(postDraft.error || voidTx.error || deleteDraft.error || convertTx.error) && (
            <div className="p-3">
              <ErrorText
                error={postDraft.error ?? voidTx.error ?? deleteDraft.error ?? convertTx.error}
              />
            </div>
          )}

          {listQuery.isPending ? (
            <Loading />
          ) : listQuery.error ? (
            <div className="p-3">
              <ErrorText error={listQuery.error} />
            </div>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>{t('common.date')}</th>
                  <th className={thClass}>{t('transactions.type')}</th>
                  <th className={thClass}>{t('transactions.number')}</th>
                  <th className={thClass}>{t('transactions.contact')}</th>
                  <th className={thClass}>{t('common.status')}</th>
                  <th className={`${thClass} text-end`}>{t('common.total')}</th>
                  <th className={`${thClass} text-end`}>{t('transactions.balanceDue')}</th>
                  <th className={thClass}>{t('transactions.journal')}</th>
                  <th className={thClass} />
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="p-6 text-center text-sm text-slate-400">
                      {t('transactions.empty')}
                    </td>
                  </tr>
                ) : (
                  items.map((row) => (
                    <tr key={row.id}>
                      <td className={`${tdClass} whitespace-nowrap`}>{row.date}</td>
                      <td className={tdClass}>{t(`transactions.types.${row.type}`)}</td>
                      <td className={`${tdClass} font-mono text-xs`}>{row.number}</td>
                      <td className={tdClass}>{row.contactName ?? '—'}</td>
                      <td className={tdClass}>
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${statusBadgeClass(row.status)}`}
                        >
                          {t(`transactions.statuses.${row.status}`)}
                        </span>
                      </td>
                      <td className={numClass}>
                        <Amount value={row.totalAmount} />
                      </td>
                      <td className={numClass}>
                        <Amount value={row.balanceDue} />
                      </td>
                      <td className={tdClass}>
                        {row.journalEntryId ? (
                          <Link
                            to={`/c/${companyId}/journals/${row.journalEntryId}`}
                            className="font-mono text-xs text-slate-700 underline hover:text-slate-950"
                          >
                            #{row.journalNumber ?? '—'}
                          </Link>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className={`${tdClass} whitespace-nowrap text-end`}>
                        <div className="inline-flex items-center gap-1.5">
                          {canWrite &&
                            (row.status === 'DRAFT' || row.status === 'POSTED') &&
                            row.type === 'ESTIMATE' && (
                              <button
                                type="button"
                                className={secondaryButtonClass}
                                disabled={convertTx.isPending}
                                onClick={() => convertTx.mutate(row.id)}
                              >
                                {t('transactions.convertToInvoice')}
                              </button>
                            )}
                          {canWrite &&
                            (row.status === 'DRAFT' || row.status === 'POSTED') &&
                            row.type === 'PURCHASE_ORDER' && (
                              <button
                                type="button"
                                className={secondaryButtonClass}
                                disabled={convertTx.isPending}
                                onClick={() => convertTx.mutate(row.id)}
                              >
                                {t('transactions.convertToBill')}
                              </button>
                            )}
                          {canPost && row.status === 'POSTED' && row.type === 'SALES_INVOICE' && (
                            <button
                              type="button"
                              className={secondaryButtonClass}
                              onClick={() => openCreateForm('CUSTOMER_PAYMENT', row)}
                            >
                              {t('transactions.receivePayment')}
                            </button>
                          )}
                          {canPost && row.status === 'POSTED' && row.type === 'SUPPLIER_BILL' && (
                            <button
                              type="button"
                              className={secondaryButtonClass}
                              onClick={() => openCreateForm('SUPPLIER_PAYMENT', row)}
                            >
                              {t('transactions.payBill')}
                            </button>
                          )}
                          {canPost && row.status === 'DRAFT' && (
                            <button
                              type="button"
                              className={secondaryButtonClass}
                              disabled={postDraft.isPending}
                              onClick={() => postDraft.mutate(row.id)}
                            >
                              {t('journals.post')}
                            </button>
                          )}
                          {canWrite && row.status === 'DRAFT' && (
                            <button
                              type="button"
                              className={dangerButtonClass}
                              disabled={deleteDraft.isPending}
                              onClick={() => {
                                if (window.confirm(t('transactions.confirmDeleteDraft'))) {
                                  deleteDraft.mutate(row.id);
                                }
                              }}
                            >
                              {t('common.delete')}
                            </button>
                          )}
                          {canPost && (row.status === 'POSTED' || row.status === 'PAID') && (
                            <button
                              type="button"
                              className={dangerButtonClass}
                              disabled={voidTx.isPending}
                              onClick={() => {
                                if (window.confirm(t('transactions.confirmVoid'))) {
                                  voidTx.mutate(row.id);
                                }
                              }}
                            >
                              {t('transactions.void')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </Card>
      )}
    </div>
  );
}
