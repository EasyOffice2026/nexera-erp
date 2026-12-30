import {
  type Account,
  type Branch,
  type Contact,
  type ContactStatement,
  type RecurrenceFrequency,
  recurrenceFrequencies,
  type RecurringTemplate,
  type RecurringTransactionType,
  recurringTransactionTypes,
  type TaxRate,
  type Transaction,
} from '@nexera/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompanyId, useName } from '../../app/company';
import { AccountPicker } from '../../components/AccountPicker';
import {
  Amount,
  buttonClass,
  Card,
  dangerButtonClass,
  ErrorText,
  Field,
  inputClass,
  secondaryButtonClass,
  tableClass,
  tdClass,
  thClass,
} from '../../components/ui';
import { useCan } from '../auth/auth-context';
import { request } from '../../lib/api';

function downloadCsv(filename: string, headers: string[], rows: string[][]): void {
  const safeCell = (v: string) =>
    /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  const esc = (v: string) => `"${safeCell(v).replace(/"/g, '""')}"`;
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function yearStartIso(): string {
  return `${new Date().getUTCFullYear()}-01-01`;
}

// ── Tax Rates / VAT manager ─────────────────────────────────────────────────
export function TaxRatesPanel({
  accounts,
  taxRates,
  onChanged,
}: {
  accounts: readonly Account[];
  taxRates: readonly TaxRate[];
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const companyId = useCompanyId();
  const canWrite = useCan('journals.write');
  const [name, setName] = useState('');
  const [rate, setRate] = useState('5');
  const [accountId, setAccountId] = useState('');

  const create = useMutation({
    mutationFn: () =>
      request<TaxRate>(`/companies/${companyId}/transactions/tax-rates`, {
        method: 'POST',
        body: { name, rate: Number(rate), accountId, isActive: true },
      }),
    onSuccess: () => {
      setName('');
      setRate('5');
      setAccountId('');
      onChanged();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      request(`/companies/${companyId}/transactions/tax-rates/${id}`, { method: 'DELETE' }),
    onSuccess: onChanged,
  });

  return (
    <div className="space-y-4">
      {canWrite && (
        <Card className="p-4">
          <h2 className="mb-3 text-base font-semibold text-slate-900">
            {t('transactions.newTaxRate')}
          </h2>
          <form
            className="grid grid-cols-1 gap-3 md:grid-cols-4"
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate();
            }}
          >
            <Field label={t('common.name')}>
              <input
                className={inputClass}
                required
                placeholder="VAT 5%"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label={t('transactions.taxRatePct')}>
              <input
                className={inputClass}
                type="number"
                step="0.001"
                min="0"
                max="100"
                required
                value={rate}
                onChange={(e) => setRate(e.target.value)}
              />
            </Field>
            <Field label={t('transactions.taxAccount')}>
              <AccountPicker
                accounts={accounts}
                required
                value={accountId}
                onChange={setAccountId}
                placeholder={t('journals.chooseAccount')}
              />
            </Field>
            <div className="flex items-end">
              <button
                type="submit"
                className={buttonClass}
                disabled={create.isPending || !name.trim() || !accountId}
              >
                {t('common.save')}
              </button>
            </div>
          </form>
          <ErrorText error={create.error} />
        </Card>
      )}

      <Card className="overflow-x-auto">
        <ErrorText error={remove.error} />
        <table className={tableClass}>
          <thead>
            <tr>
              <th className={thClass}>{t('common.name')}</th>
              <th className={`${thClass} text-end`}>{t('transactions.taxRatePct')}</th>
              <th className={thClass}>{t('transactions.taxAccount')}</th>
              <th className={thClass} />
            </tr>
          </thead>
          <tbody>
            {taxRates.length === 0 ? (
              <tr>
                <td colSpan={4} className={`${tdClass} text-center text-slate-500`}>
                  {t('transactions.emptyTaxRates')}
                </td>
              </tr>
            ) : (
              taxRates.map((tr) => (
                <tr key={tr.id}>
                  <td className={`${tdClass} font-medium text-slate-900`}>{tr.name}</td>
                  <td className={`${tdClass} text-end font-mono`}>{tr.rate}%</td>
                  <td className={`${tdClass} font-mono text-xs text-slate-600`}>
                    {tr.accountCode}
                  </td>
                  <td className={`${tdClass} text-end`}>
                    {canWrite && (
                      <button
                        type="button"
                        className={dangerButtonClass}
                        onClick={() => {
                          if (window.confirm(t('transactions.confirmDeleteTaxRate'))) {
                            remove.mutate(tr.id);
                          }
                        }}
                      >
                        {t('common.delete')}
                      </button>
                    )}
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

// ── Recurring Templates panel ───────────────────────────────────────────────
export function RecurringPanel({
  accounts,
  branches,
  contacts,
  taxRates,
  onGenerated,
}: {
  accounts: readonly Account[];
  branches: readonly Branch[];
  contacts: readonly Contact[];
  taxRates: readonly TaxRate[];
  onGenerated: () => void;
}) {
  const { t } = useTranslation();
  const companyId = useCompanyId();
  const nameOf = useName();
  const queryClient = useQueryClient();
  const canWrite = useCan('journals.write');
  const canPost = useCan('journals.post');

  const [name, setName] = useState('');
  const [type, setType] = useState<RecurringTransactionType>('SALES_INVOICE');
  const [frequency, setFrequency] = useState<RecurrenceFrequency>('MONTHLY');
  const [nextRunDate, setNextRunDate] = useState(todayIso());
  const [endDate, setEndDate] = useState('');
  const [autoPost, setAutoPost] = useState(false);
  const [contactId, setContactId] = useState('');
  const [counterAccountId, setCounterAccountId] = useState('');
  const [lineAccountId, setLineAccountId] = useState('');
  const [lineBranchId, setLineBranchId] = useState('');
  const [lineTaxRateId, setLineTaxRateId] = useState('');
  const [lineDesc, setLineDesc] = useState('');
  const [lineAmount, setLineAmount] = useState('');
  const [runNotice, setRunNotice] = useState<string | null>(null);

  const templates = useQuery({
    queryKey: ['recurring-templates', companyId],
    queryFn: () => request<RecurringTemplate[]>(`/companies/${companyId}/transactions/recurring`),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['recurring-templates', companyId] });
    onGenerated();
  };

  const create = useMutation({
    mutationFn: () =>
      request<RecurringTemplate>(`/companies/${companyId}/transactions/recurring`, {
        method: 'POST',
        body: {
          name,
          type,
          frequency,
          nextRunDate,
          endDate: endDate || null,
          autoPost: autoPost && canPost,
          contactId: contactId || null,
          counterAccountId,
          reference: name,
          notes: '',
          isActive: true,
          lines: [
            {
              accountId: lineAccountId,
              branchId: lineBranchId || null,
              taxRateId: lineTaxRateId || null,
              description: lineDesc || name,
              amount: lineAmount,
            },
          ],
        },
      }),
    onSuccess: () => {
      setName('');
      setLineDesc('');
      setLineAmount('');
      refresh();
    },
  });

  const runOne = useMutation({
    mutationFn: (id: string) =>
      request<Transaction>(`/companies/${companyId}/transactions/recurring/${id}/run`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: (created) => {
      setRunNotice(t('transactions.recurringGeneratedOne', { number: created.number }));
      refresh();
    },
  });

  const runDue = useMutation({
    mutationFn: () =>
      request<{ created: Transaction[]; errors: { name: string; message: string }[] }>(
        `/companies/${companyId}/transactions/recurring/run-due`,
        { method: 'POST', body: {} },
      ),
    onSuccess: (res) => {
      setRunNotice(t('transactions.recurringGeneratedMany', { count: res.created.length }));
      refresh();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      request(`/companies/${companyId}/transactions/recurring/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-slate-600">{t('transactions.recurringHint')}</p>
        {canWrite && (
          <button
            type="button"
            className={buttonClass}
            disabled={runDue.isPending}
            onClick={() => runDue.mutate()}
          >
            {t('transactions.runDueNow')}
          </button>
        )}
      </div>

      {runNotice && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {runNotice}
        </div>
      )}

      {canWrite && (
        <Card className="p-4">
          <h2 className="mb-3 text-base font-semibold text-slate-900">
            {t('transactions.newRecurring')}
          </h2>
          <form
            className="grid grid-cols-1 gap-3 md:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate();
            }}
          >
            <Field label={t('common.name')}>
              <input
                className={inputClass}
                required
                placeholder="Monthly rent / retainer"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label={t('transactions.type')}>
              <select
                className={inputClass}
                value={type}
                onChange={(e) => setType(e.target.value as RecurringTransactionType)}
              >
                {recurringTransactionTypes.map((ty) => (
                  <option key={ty} value={ty}>
                    {t(`transactions.types.${ty}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('transactions.frequency')}>
              <select
                className={inputClass}
                value={frequency}
                onChange={(e) => setFrequency(e.target.value as RecurrenceFrequency)}
              >
                {recurrenceFrequencies.map((f) => (
                  <option key={f} value={f}>
                    {t(`transactions.frequencies.${f}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('transactions.nextRunDate')}>
              <input
                className={inputClass}
                type="date"
                required
                value={nextRunDate}
                onChange={(e) => setNextRunDate(e.target.value)}
              />
            </Field>
            <Field label={t('transactions.endDate')}>
              <input
                className={inputClass}
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
              />
            </Field>
            <Field label={t('transactions.contact')}>
              <select
                className={inputClass}
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">{t('transactions.noContact')}</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label={
                type === 'SALES_INVOICE'
                  ? t('transactions.receivableAccount')
                  : type === 'SUPPLIER_BILL'
                    ? t('transactions.payableAccount')
                    : t('transactions.paymentAccount')
              }
            >
              <AccountPicker
                accounts={accounts}
                required
                value={counterAccountId}
                onChange={setCounterAccountId}
                placeholder={t('journals.chooseAccount')}
              />
            </Field>
            <Field label={t('journals.account')}>
              <AccountPicker
                accounts={accounts}
                required
                value={lineAccountId}
                onChange={setLineAccountId}
                placeholder={t('journals.chooseAccount')}
              />
            </Field>
            <Field label={t('journals.amount')}>
              <input
                className={inputClass}
                required
                placeholder="0.000"
                value={lineAmount}
                onChange={(e) => setLineAmount(e.target.value)}
              />
            </Field>
            <Field label={t('common.branch')}>
              <select
                className={inputClass}
                value={lineBranchId}
                onChange={(e) => setLineBranchId(e.target.value)}
              >
                <option value="">{t('journals.noBranch')}</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {nameOf(b.name)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('transactions.taxRate')}>
              <select
                className={inputClass}
                value={lineTaxRateId}
                onChange={(e) => setLineTaxRateId(e.target.value)}
              >
                <option value="">{t('transactions.noTax')}</option>
                {taxRates
                  .filter((r) => r.isActive)
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.rate}%)
                    </option>
                  ))}
              </select>
            </Field>
            <Field label={t('common.description')}>
              <input
                className={inputClass}
                value={lineDesc}
                onChange={(e) => setLineDesc(e.target.value)}
              />
            </Field>
            <div className="flex items-center gap-4 md:col-span-3">
              {canPost && (
                <label className="flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={autoPost}
                    onChange={(e) => setAutoPost(e.target.checked)}
                  />
                  {t('transactions.autoPost')}
                </label>
              )}
              <button
                type="submit"
                className={buttonClass}
                disabled={
                  create.isPending ||
                  !name.trim() ||
                  !counterAccountId ||
                  !lineAccountId ||
                  !lineAmount
                }
              >
                {t('common.save')}
              </button>
            </div>
          </form>
          <ErrorText error={create.error} />
        </Card>
      )}

      <Card className="overflow-x-auto">
        <ErrorText error={runOne.error ?? runDue.error ?? remove.error} />
        <table className={tableClass}>
          <thead>
            <tr>
              <th className={thClass}>{t('common.name')}</th>
              <th className={thClass}>{t('transactions.type')}</th>
              <th className={thClass}>{t('transactions.contact')}</th>
              <th className={thClass}>{t('transactions.frequency')}</th>
              <th className={thClass}>{t('transactions.nextRunDate')}</th>
              <th className={thClass}>{t('common.status')}</th>
              <th className={thClass} />
            </tr>
          </thead>
          <tbody>
            {(templates.data ?? []).length === 0 ? (
              <tr>
                <td colSpan={7} className={`${tdClass} text-center text-slate-500`}>
                  {t('transactions.emptyRecurring')}
                </td>
              </tr>
            ) : (
              (templates.data ?? []).map((tpl) => (
                <tr key={tpl.id}>
                  <td className={`${tdClass} font-medium text-slate-900`}>{tpl.name}</td>
                  <td className={tdClass}>{t(`transactions.types.${tpl.type}`)}</td>
                  <td className={tdClass}>{tpl.contactName ?? '—'}</td>
                  <td className={tdClass}>{t(`transactions.frequencies.${tpl.frequency}`)}</td>
                  <td className={`${tdClass} font-mono text-xs`}>{tpl.nextRunDate}</td>
                  <td className={tdClass}>
                    <span
                      className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                        tpl.isActive
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {tpl.isActive ? t('users.active') : t('users.inactive')}
                    </span>
                  </td>
                  <td className={`${tdClass} text-end`}>
                    <div className="flex justify-end gap-1.5">
                      {canWrite && tpl.isActive && (
                        <button
                          type="button"
                          className={secondaryButtonClass}
                          disabled={runOne.isPending}
                          onClick={() => runOne.mutate(tpl.id)}
                        >
                          {t('transactions.generateNow')}
                        </button>
                      )}
                      {canWrite && (
                        <button
                          type="button"
                          className={dangerButtonClass}
                          onClick={() => {
                            if (window.confirm(t('transactions.confirmDeleteRecurring'))) {
                              remove.mutate(tpl.id);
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

// ── Customer / Supplier Statement viewer ────────────────────────────────────
export function ContactStatementView({
  contact,
  onClose,
}: {
  contact: Contact;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const companyId = useCompanyId();
  const [from, setFrom] = useState(yearStartIso());
  const [to, setTo] = useState(todayIso());
  const [perspective, setPerspective] = useState<'CUSTOMER' | 'SUPPLIER'>(
    contact.kind === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER',
  );

  const statement = useQuery({
    queryKey: ['contact-statement', companyId, contact.id, from, to, perspective],
    queryFn: () =>
      request<ContactStatement>(
        `/companies/${companyId}/transactions/contacts/${contact.id}/statement?from=${from}&to=${to}&perspective=${perspective}`,
      ),
  });

  function exportCsv() {
    const data = statement.data;
    if (!data) return;
    downloadCsv(
      `statement-${data.contact.name.replace(/\s+/g, '-').toLowerCase()}-${from}-${to}.csv`,
      [
        t('common.date'),
        t('transactions.type'),
        t('transactions.number'),
        t('common.reference'),
        t('journals.amount'),
        t('common.balance'),
      ],
      [
        [from, t('transactions.openingBalance'), '', '', '', data.openingBalance],
        ...data.rows.map((r) => [
          r.date,
          t(`transactions.types.${r.type}`),
          r.number,
          r.reference,
          r.signedAmount,
          r.runningBalance,
        ]),
        [to, t('transactions.closingBalance'), '', '', '', data.closingBalance],
      ],
    );
  }

  return (
    <Card className="mb-4 border border-slate-300 p-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            {t('transactions.statementTitle', { name: contact.name })}
          </h2>
          <p className="text-xs text-slate-500">
            {[contact.email, contact.phone, contact.taxNumber].filter(Boolean).join(' · ') || '—'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          {contact.kind === 'BOTH' && (
            <select
              className={inputClass}
              value={perspective}
              onChange={(e) => setPerspective(e.target.value as 'CUSTOMER' | 'SUPPLIER')}
            >
              <option value="CUSTOMER">{t('transactions.kinds.CUSTOMER')}</option>
              <option value="SUPPLIER">{t('transactions.kinds.SUPPLIER')}</option>
            </select>
          )}
          <input
            type="date"
            className={inputClass}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <input
            type="date"
            className={inputClass}
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={!statement.data}
            onClick={exportCsv}
          >
            {t('transactions.exportCsv')}
          </button>
          <button type="button" className={secondaryButtonClass} onClick={() => window.print()}>
            {t('transactions.print')}
          </button>
          <button type="button" className={secondaryButtonClass} onClick={onClose}>
            {t('common.cancel')}
          </button>
        </div>
      </div>

      <ErrorText error={statement.error} />

      {statement.data && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
            {(
              [
                ['current', statement.data.aging.current],
                ['days1to30', statement.data.aging.days1to30],
                ['days31to60', statement.data.aging.days31to60],
                ['days61to90', statement.data.aging.days61to90],
                ['over90', statement.data.aging.over90],
              ] as const
            ).map(([key, value]) => (
              <div key={key} className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
                <div className="text-xs text-slate-500">{t(`transactions.aging.${key}`)}</div>
                <div className="mt-0.5 text-sm font-semibold text-slate-900">
                  <Amount value={value} />
                </div>
              </div>
            ))}
          </div>

          <div className="overflow-x-auto">
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>{t('common.date')}</th>
                  <th className={thClass}>{t('transactions.type')}</th>
                  <th className={thClass}>{t('transactions.number')}</th>
                  <th className={thClass}>{t('common.reference')}</th>
                  <th className={`${thClass} text-end`}>{t('journals.amount')}</th>
                  <th className={`${thClass} text-end`}>{t('common.balance')}</th>
                </tr>
              </thead>
              <tbody>
                <tr className="bg-slate-50 font-medium">
                  <td className={`${tdClass} font-mono text-xs`}>{statement.data.from}</td>
                  <td colSpan={4} className={tdClass}>
                    {t('transactions.openingBalance')}
                  </td>
                  <td className={`${tdClass} text-end`}>
                    <Amount value={statement.data.openingBalance} />
                  </td>
                </tr>
                {statement.data.rows.map((row) => (
                  <tr key={row.id}>
                    <td className={`${tdClass} font-mono text-xs`}>{row.date}</td>
                    <td className={tdClass}>{t(`transactions.types.${row.type}`)}</td>
                    <td className={`${tdClass} font-mono text-xs`}>{row.number}</td>
                    <td className={tdClass}>{row.reference || '—'}</td>
                    <td className={`${tdClass} text-end`}>
                      <Amount value={row.signedAmount} />
                    </td>
                    <td className={`${tdClass} text-end font-medium`}>
                      <Amount value={row.runningBalance} />
                    </td>
                  </tr>
                ))}
                <tr className="bg-slate-100 font-semibold">
                  <td className={`${tdClass} font-mono text-xs`}>{statement.data.to}</td>
                  <td colSpan={4} className={tdClass}>
                    {t('transactions.closingBalance')}
                  </td>
                  <td className={`${tdClass} text-end`}>
                    <Amount value={statement.data.closingBalance} />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}
