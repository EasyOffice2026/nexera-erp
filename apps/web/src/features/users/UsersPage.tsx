import { roles, type Language, type Role } from '@nexera/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonClass,
  Card,
  ErrorText,
  Field,
  inputClass,
  Loading,
  PageHeader,
  secondaryButtonClass,
  tableClass,
  tdClass,
  thClass,
} from '../../components/ui';
import { request } from '../../lib/api';
import { useAuth, useCan } from '../auth/auth-context';

interface UserRow {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  language: Language;
  isActive: boolean;
  lastLoginAt: string | null;
}

function NewUserForm({ onCreated }: { onCreated: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    fullName: '',
    email: '',
    role: 'accountant' as Role,
    language: 'en' as Language,
    password: '',
  });

  const create = useMutation({
    mutationFn: () =>
      request<UserRow>('/users', {
        method: 'POST',
        body: form,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['users'] });
      onCreated();
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <Card className="mb-4">
      <form onSubmit={onSubmit} className="grid gap-3 sm:grid-cols-2">
        <Field label={t('users.fullName')}>
          <input
            required
            className={inputClass}
            value={form.fullName}
            onChange={(e) => setForm({ ...form, fullName: e.target.value })}
          />
        </Field>
        <Field label={t('auth.email')}>
          <input
            required
            type="email"
            dir="ltr"
            className={inputClass}
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
        </Field>
        <Field label={t('users.role')}>
          <select
            className={inputClass}
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value as Role })}
          >
            {roles.map((role) => (
              <option key={role} value={role}>
                {t(`users.roles.${role}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('users.language')}>
          <select
            className={inputClass}
            value={form.language}
            onChange={(e) => setForm({ ...form, language: e.target.value as Language })}
          >
            <option value="en">English</option>
            <option value="ar">العربية</option>
          </select>
        </Field>
        <Field label={t('auth.password')}>
          <input
            required
            type="password"
            minLength={10}
            className={inputClass}
            placeholder={t('users.passwordHint')}
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
        </Field>
        <div className="flex items-end gap-2">
          <button type="submit" disabled={create.isPending} className={buttonClass}>
            {t('common.create')}
          </button>
          <ErrorText error={create.error} />
        </div>
      </form>
    </Card>
  );
}

export function UsersPage() {
  const { t } = useTranslation();
  const { user: currentUser } = useAuth();
  const canManage = useCan('users.manage');
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);

  const users = useQuery({
    queryKey: ['users'],
    queryFn: () => request<UserRow[]>('/users'),
    enabled: canManage,
  });

  const update = useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: Partial<{ role: Role; isActive: boolean; language: Language }>;
    }) => request<UserRow>(`/users/${id}`, { method: 'PATCH', body: patch }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['users'] });
    },
  });

  if (!canManage) {
    return (
      <Card>
        <p className="text-sm text-slate-600">{t('users.noAccess')}</p>
      </Card>
    );
  }

  return (
    <div>
      <PageHeader title={t('users.title')}>
        <button
          type="button"
          className={adding ? secondaryButtonClass : buttonClass}
          onClick={() => setAdding((v) => !v)}
        >
          {adding ? t('common.cancel') : t('users.new')}
        </button>
      </PageHeader>
      {adding && <NewUserForm onCreated={() => setAdding(false)} />}
      {update.error && (
        <div className="mb-3">
          <ErrorText error={update.error} />
        </div>
      )}
      {users.isPending && <Loading />}
      {users.error && <ErrorText error={users.error} />}
      {users.data && (
        <Card className="overflow-x-auto p-0">
          <table className={tableClass}>
            <thead>
              <tr>
                <th className={thClass}>{t('users.fullName')}</th>
                <th className={thClass}>{t('auth.email')}</th>
                <th className={thClass}>{t('users.role')}</th>
                <th className={thClass}>{t('common.status')}</th>
                <th className={thClass}>{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {users.data.map((row) => {
                const isSelf = row.id === currentUser?.id;
                return (
                  <tr key={row.id}>
                    <td className={tdClass}>{row.fullName}</td>
                    <td className={tdClass} dir="ltr">
                      {row.email}
                    </td>
                    <td className={tdClass}>
                      <select
                        aria-label={t('users.role')}
                        disabled={isSelf || update.isPending}
                        className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm disabled:bg-slate-100"
                        value={row.role}
                        onChange={(e) =>
                          update.mutate({ id: row.id, patch: { role: e.target.value as Role } })
                        }
                      >
                        {roles.map((role) => (
                          <option key={role} value={role}>
                            {t(`users.roles.${role}`)}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className={tdClass}>
                      <span
                        className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                          row.isActive
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-slate-200 text-slate-600'
                        }`}
                      >
                        {row.isActive ? t('users.active') : t('users.inactive')}
                      </span>
                    </td>
                    <td className={tdClass}>
                      {!isSelf && (
                        <button
                          type="button"
                          disabled={update.isPending}
                          className={secondaryButtonClass}
                          onClick={() =>
                            update.mutate({ id: row.id, patch: { isActive: !row.isActive } })
                          }
                        >
                          {row.isActive ? t('users.deactivate') : t('users.activate')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
