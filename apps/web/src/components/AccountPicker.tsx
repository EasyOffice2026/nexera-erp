import type { Account } from '@nexera/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useName } from '../app/company';
import { inputClass } from './ui';

export function AccountPicker({
  accounts,
  value,
  onChange,
  placeholder,
  ariaLabel,
  className = inputClass,
  disabled = false,
  required = false,
}: {
  accounts: readonly Account[];
  value: string;
  onChange: (accountId: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
  required?: boolean;
}) {
  const { t } = useTranslation();
  const name = useName();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlighted, setHighlighted] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);

  const selected = useMemo(
    () => accounts.find((row) => row.id === value) ?? null,
    [accounts, value],
  );
  const labelOf = (row: Account) => `${row.code} · ${name(row.name)}`;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return accounts;
    return accounts.filter(
      (row) =>
        row.code.toLowerCase().includes(needle) ||
        row.name.en.toLowerCase().includes(needle) ||
        row.name.ar.toLowerCase().includes(needle),
    );
  }, [accounts, query]);

  useEffect(() => {
    if (!open) return;
    function onDocMouseDown(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [open]);

  function pick(accountId: string) {
    onChange(accountId);
    setOpen(false);
    setQuery('');
  }

  const activeIndex = filtered.length === 0 ? -1 : Math.min(highlighted, filtered.length - 1);

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-label={ariaLabel}
          disabled={disabled}
          required={required && !value}
          placeholder={placeholder ?? t('bank.chooseAccount')}
          className={`${className} ${value && !disabled ? 'pe-8' : ''}`}
          value={open ? query : selected ? labelOf(selected) : ''}
          onFocus={() => {
            setOpen(true);
            setQuery('');
            setHighlighted(0);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setHighlighted(0);
            if (!event.target.value && value) {
              onChange('');
            }
          }}
          onKeyDown={(event) => {
            if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              setOpen(true);
              return;
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setHighlighted((prev) => (filtered.length ? (prev + 1) % filtered.length : 0));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setHighlighted((prev) =>
                filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0,
              );
            } else if (event.key === 'Enter' && open) {
              event.preventDefault();
              if (activeIndex >= 0) pick(filtered[activeIndex]!.id);
            } else if (event.key === 'Escape') {
              setOpen(false);
              setQuery('');
            }
          }}
        />
        {value && !disabled && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('common.clear')}
            className="absolute inset-y-0 end-1.5 my-auto flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            onMouseDown={(event) => {
              event.preventDefault();
              onChange('');
              setQuery('');
              setOpen(true);
            }}
          >
            ×
          </button>
        )}
      </div>
      {open && !disabled && (
        <ul
          role="listbox"
          className="absolute start-0 z-30 mt-1 max-h-60 w-full min-w-[16rem] overflow-y-auto rounded-md border border-slate-200 bg-white py-1 text-sm shadow-lg"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-slate-400">{t('common.noMatches')}</li>
          ) : (
            filtered.map((row, index) => (
              <li
                key={row.id}
                role="option"
                aria-selected={row.id === value}
                className={`cursor-pointer px-3 py-1.5 ${
                  index === activeIndex
                    ? 'bg-slate-900 text-white'
                    : row.id === value
                      ? 'bg-slate-100 font-medium text-slate-900'
                      : 'text-slate-700 hover:bg-slate-50'
                }`}
                onMouseEnter={() => setHighlighted(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(row.id);
                }}
              >
                <span className="font-mono text-xs opacity-75">{row.code}</span> · {name(row.name)}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
