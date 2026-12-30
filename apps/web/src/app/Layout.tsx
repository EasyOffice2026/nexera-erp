import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { secondaryButtonClass } from '../components/ui';
import { useAuth, useCan } from '../features/auth/auth-context';
import { LanguageSwitcher } from '../i18n/LanguageSwitcher';
import { useCompanies, useName } from './company';

function SidebarCreateMenu({
  companyId,
  onNavigate,
}: {
  companyId: string;
  onNavigate: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  function openNew(type: string) {
    setOpen(false);
    onNavigate();
    void navigate(`/c/${companyId}/transactions?new=${type}`);
  }

  const itemClass =
    'block w-full rounded px-2.5 py-1.5 text-start text-sm text-slate-700 hover:bg-slate-100';

  return (
    <div ref={ref} className="relative px-3 pt-2 pb-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-center gap-1.5 rounded-full border border-emerald-500/70 bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-emerald-500"
      >
        <span className="text-base leading-none">+</span>
        <span>{t('transactions.new')}</span>
      </button>

      {open && (
        <div className="fixed start-4 top-28 z-50 grid max-h-[calc(100vh-8rem)] w-[calc(100vw-2rem)] max-w-[36rem] grid-cols-1 gap-4 overflow-y-auto rounded-lg border border-slate-200 bg-white p-4 text-slate-900 shadow-2xl sm:grid-cols-3 md:start-64 md:top-16 md:max-h-[calc(100vh-5rem)]">
          <div>
            <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              {t('transactions.groupCustomers')}
            </h3>
            <button type="button" className={itemClass} onClick={() => openNew('SALES_INVOICE')}>
              {t('transactions.types.SALES_INVOICE')}
            </button>
            <button type="button" className={itemClass} onClick={() => openNew('CUSTOMER_PAYMENT')}>
              {t('transactions.types.CUSTOMER_PAYMENT')}
            </button>
            <button type="button" className={itemClass} onClick={() => openNew('ESTIMATE')}>
              {t('transactions.types.ESTIMATE')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => openNew('SALES_CREDIT_NOTE')}
            >
              {t('transactions.types.SALES_CREDIT_NOTE')}
            </button>
          </div>

          <div>
            <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
              {t('transactions.groupSuppliers')}
            </h3>
            <button type="button" className={itemClass} onClick={() => openNew('SUPPLIER_BILL')}>
              {t('transactions.types.SUPPLIER_BILL')}
            </button>
            <button type="button" className={itemClass} onClick={() => openNew('SUPPLIER_PAYMENT')}>
              {t('transactions.types.SUPPLIER_PAYMENT')}
            </button>
            <button type="button" className={itemClass} onClick={() => openNew('PURCHASE_ORDER')}>
              {t('transactions.types.PURCHASE_ORDER')}
            </button>
            <button type="button" className={itemClass} onClick={() => openNew('EXPENSE')}>
              {t('transactions.types.EXPENSE')}
            </button>
            <button
              type="button"
              className={itemClass}
              onClick={() => openNew('SUPPLIER_CREDIT_NOTE')}
            >
              {t('transactions.types.SUPPLIER_CREDIT_NOTE')}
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
                onNavigate();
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
                onNavigate();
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

function sideLinkClass(active: boolean) {
  return `block rounded-md px-3 py-1.5 text-sm transition-colors ${
    active
      ? 'bg-emerald-600/20 font-medium text-emerald-300'
      : 'text-slate-300 hover:bg-slate-800 hover:text-white'
  }`;
}

export function Layout() {
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const canManageUsers = useCan('users.manage');
  const canWrite = useCan('journals.write');
  const { companyId } = useParams();
  const location = useLocation();
  const companies = useCompanies();
  const name = useName();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const currentTab = new URLSearchParams(location.search).get('tab') ?? 'all';
  const onTransactions = companyId ? location.pathname === `/c/${companyId}/transactions` : false;

  // Choosing a company opens its own dashboard.
  function switchCompany(id: string) {
    setMobileOpen(false);
    void navigate(`/c/${id}/dashboard`);
  }

  const txTabs = [
    { key: 'all', label: t('transactions.tabs.all'), to: `/c/${companyId}/transactions` },
    {
      key: 'sales',
      label: t('transactions.tabs.sales'),
      to: `/c/${companyId}/transactions?tab=sales`,
    },
    {
      key: 'bills',
      label: t('transactions.tabs.bills'),
      to: `/c/${companyId}/transactions?tab=bills`,
    },
    {
      key: 'contacts',
      label: t('transactions.tabs.contacts'),
      to: `/c/${companyId}/transactions?tab=contacts`,
    },
    {
      key: 'recurring',
      label: t('transactions.tabs.recurring'),
      to: `/c/${companyId}/transactions?tab=recurring`,
    },
    {
      key: 'tax',
      label: t('transactions.tabs.tax'),
      to: `/c/${companyId}/transactions?tab=tax`,
    },
  ] as const;

  const accountingSections = [
    'bank',
    'journals',
    'accounts',
    'periods',
    'reports',
    'xbrl',
  ] as const;

  return (
    <div className="flex min-h-screen bg-slate-100 print:block print:bg-white">
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/50 md:hidden print:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      <aside
        className={`fixed inset-y-0 start-0 z-40 flex w-60 shrink-0 flex-col bg-slate-900 text-slate-100 transition-transform md:sticky md:top-0 md:h-screen md:translate-x-0 print:hidden ${
          mobileOpen
            ? 'translate-x-0'
            : '-translate-x-full rtl:translate-x-full md:rtl:translate-x-0'
        }`}
      >
        <div className="border-b border-slate-800 px-4 py-3.5">
          <div className="text-base font-bold tracking-tight text-white">{t('app.name')}</div>
          <select
            aria-label={t('nav.company')}
            className="mt-2 w-full rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
            value={companyId ?? ''}
            onChange={(event) => switchCompany(event.target.value)}
          >
            {!companyId && <option value="">{t('nav.company')}</option>}
            {companies.data?.map((company) => (
              <option key={company.id} value={company.id}>
                {name(company.name)}
              </option>
            ))}
          </select>
        </div>

        {companyId && canWrite && (
          <SidebarCreateMenu companyId={companyId} onNavigate={() => setMobileOpen(false)} />
        )}

        <nav className="flex-1 space-y-5 overflow-y-auto px-3 pb-6">
          {companyId && (
            <>
              <div className="space-y-0.5">
                <NavLink
                  to={`/c/${companyId}/dashboard`}
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) => sideLinkClass(isActive)}
                >
                  {t('nav.dashboard')}
                </NavLink>
              </div>

              <div>
                <div className="mb-1 px-3 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
                  {t('nav.transactions')}
                </div>
                <div className="space-y-0.5">
                  {txTabs.map((item) => (
                    <Link
                      key={item.key}
                      to={item.to}
                      onClick={() => setMobileOpen(false)}
                      className={sideLinkClass(onTransactions && currentTab === item.key)}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-1 px-3 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
                  {t('nav.accounting')}
                </div>
                <div className="space-y-0.5">
                  {accountingSections.map((section) => (
                    <NavLink
                      key={section}
                      to={`/c/${companyId}/${section}`}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) => sideLinkClass(isActive)}
                    >
                      {t(`nav.${section}`)}
                    </NavLink>
                  ))}
                </div>
              </div>
            </>
          )}

          <div>
            <div className="mb-1 px-3 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
              {t('nav.organization')}
            </div>
            <div className="space-y-0.5">
              <NavLink
                to="/companies"
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) => sideLinkClass(isActive)}
              >
                {t('nav.companies')}
              </NavLink>
              {canManageUsers && (
                <NavLink
                  to="/users"
                  onClick={() => setMobileOpen(false)}
                  className={({ isActive }) => sideLinkClass(isActive)}
                >
                  {t('nav.users')}
                </NavLink>
              )}
            </div>
          </div>
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2.5 print:hidden">
          <button
            type="button"
            aria-label="Menu"
            className="rounded-md border border-slate-300 px-2.5 py-1 text-sm text-slate-700 hover:bg-slate-100 md:hidden"
            onClick={() => setMobileOpen((v) => !v)}
          >
            ☰
          </button>
          <div className="ms-auto flex items-center gap-2">
            <span className="text-sm text-slate-500">
              {user?.fullName} · {user?.tenant.name}
            </span>
            <LanguageSwitcher />
            <button type="button" className={secondaryButtonClass} onClick={() => void logout()}>
              {t('auth.signOut')}
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 p-4 md:p-6 print:max-w-none print:p-0">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
