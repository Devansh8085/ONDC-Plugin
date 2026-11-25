import React, { useState } from 'react';
import { notify } from '../host';
import { ondcErrorMessage, ondcTermsApi, useOndcQuery } from '../api';
import { useOndcSetup } from '../setupState';
import { Badge, EmptyState, ErrorNote, Note, Section, Spinner, Th, btn, dateOnly, smallInput } from './ondcUi';
import { OndcPageHeader } from './OndcPageHeader';

/*
 * BPP terms: the terms this node sends to buyer apps, and the terms each buyer app sent back.
 * A change applies to new orders; a confirmed order keeps the terms it was confirmed with.
 */
const LABELS = {
  np_type: 'Participant type', accept_bap_terms: 'Accepts buyer app terms', tax_number: 'GSTIN', provider_tax_number: 'PAN',
  max_liability: 'Maximum liability', max_liability_cap: 'Maximum liability cap', mandatory_arbitration: 'Mandatory arbitration',
  court_jurisdiction: 'Court jurisdiction', delay_interest: 'Delay interest'
};
const FIELDS = [
  { key: 'max_liability', hint: 'As in your ONDC agreement, e.g. 2', numeric: true },
  { key: 'max_liability_cap', hint: 'In rupees, e.g. 10000.00', numeric: true },
  { key: 'delay_interest', hint: 'e.g. 7.50', numeric: true },
  { key: 'court_jurisdiction', hint: 'City, e.g. Bhopal' },
  { key: 'mandatory_arbitration', options: [['true', 'Yes'], ['false', 'No']] },
  { key: 'np_type', options: [['ISN', 'ISN (one seller)'], ['MSN', 'MSN (marketplace)']], hint: 'Must match your ONDC registration' }
];

const TermsForm = ({ data, admin, onSaved }) => {
  const [values, setValues] = useState(data.values);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty = FIELDS.some((f) => values[f.key] !== data.values[f.key]);
  const set = (key, v) => setValues({ ...values, [key]: v });
  const emptyLabel = (f) => {
    if (f.key === 'np_type') return data.defaults.np_type ? `From .env: ${data.defaults.np_type}` : `Automatic: ${data.auto_np_type}`;
    return data.defaults[f.key] ? `From .env: ${data.defaults[f.key]}` : 'Not sent';
  };
  const submit = async (e) => {
    e.preventDefault();
    if (!window.confirm('Save these terms?\n\nEvery new order will carry them, and they bind the seller. Orders already confirmed keep their terms.')) return;
    setBusy(true);
    setError('');
    try {
      await ondcTermsApi.save(values);
      notify({ type: 'success', title: 'Terms saved', text: 'New orders will carry them.' });
      await onSaved();
    } catch (err) {
      setError(ondcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {FIELDS.map((f) => (
          <label key={f.key} className="block text-[12.5px] font-semibold text-[#352414]">{LABELS[f.key]}
            {f.options ? (
              <select className={`${smallInput} mt-1`} disabled={!admin} value={values[f.key]} onChange={(e) => set(f.key, e.target.value)}>
                <option value="">{emptyLabel(f)}</option>
                {f.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            ) : (
              <input className={`${smallInput} mt-1`} readOnly={!admin} inputMode={f.numeric ? 'decimal' : undefined} maxLength={f.numeric ? 13 : 100} value={values[f.key]} placeholder={emptyLabel(f)} onChange={(e) => set(f.key, e.target.value)} />
            )}
            {f.hint && <span className="mt-1 block text-[12px] font-normal text-[#6B5440]">{f.hint}</span>}
          </label>
        ))}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {admin ? (
        <div className="flex gap-2">
          <button type="submit" className={btn.primary} disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save terms'}</button>
          {dirty && <button type="button" className={btn.secondary} onClick={() => setValues(data.values)}>Undo</button>}
        </div>
      ) : <p className="text-[12.5px] text-[#6B5440]">Only an admin can change the terms.</p>}
    </form>
  );
};

export function OndcTermsPage() {
  const { canSetup: admin } = useOndcSetup();
  const query = useOndcQuery('terms', ondcTermsApi.get, { keepPrevious: true });
  const [open, setOpen] = useState('');
  const d = query.data;
  return (
    <div className="space-y-6">
      <OndcPageHeader title="BPP terms" subtitle="The seller-side terms sent to buyer apps with every order." />
      {query.isLoading && <Spinner />}
      {query.isError && <ErrorNote>Could not load the terms: {ondcErrorMessage(query.error)}</ErrorNote>}
      {d && (
        <>
          <Section title="Our terms" subtitle="Leave a field empty to use the plugin .env value, or to send nothing. Enter only what your signed ONDC agreement says.">
            <TermsForm key={JSON.stringify(d.values)} data={d} admin={admin} onSaved={query.refetch} />
          </Section>

          <Section title="What buyer apps receive" subtitle="In on_init and on_confirm. Empty terms are left out.">
            <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {d.sent.map((e) => <div key={e.code} className="o-dl-cell"><dt className="text-[12px] text-[#6B5440]">{LABELS[e.code] || e.code}</dt><dd className="break-all text-[13.5px] font-semibold text-[#352414]">{e.value}</dd></div>)}
            </dl>
            {!d.tax_number && <Note tone="warn" className="mt-4">GSTIN is not set, so it is not sent. Set SELLER_GST in the plugin .env and restart the backend.</Note>}
            {!d.provider_tax_number && <Note tone="warn" className="mt-4">{d.multi ? 'SELLER_PAN is not set. Sellers with their own PAN send theirs; the others send none.' : 'PAN is not set, so it is not sent. Set SELLER_PAN in the plugin .env and restart the backend.'}</Note>}
          </Section>

          <Section flush title="Terms from buyer apps" subtitle="The latest bap_terms each buyer app sent in init or confirm.">
            {!d.buyers.length ? <EmptyState title="No buyer app terms yet" /> : (
              <div className="overflow-x-auto">
                <table className="o-tbl min-w-[640px]">
                  <thead><tr>{['Buyer app', 'Accepts our terms', 'Received'].map((h) => <Th key={h}>{h}</Th>)}<th aria-label="Action" /></tr></thead>
                  <tbody>
                    {d.buyers.map((b) => (
                      <React.Fragment key={b.bap_id}>
                        <tr>
                          <td className="font-semibold text-[#352414] break-all">{b.bap_id}{b.is_test && <Badge className="ml-2">Workbench test</Badge>}</td>
                          <td>{b.accepts === null ? 'Not stated' : <Badge tone={b.accepts === 'Y' ? 'green' : 'red'} dot>{b.accepts === 'Y' ? 'Yes' : b.accepts}</Badge>}</td>
                          <td className="whitespace-nowrap">{dateOnly(b.at)}, {b.action}</td>
                          <td className="text-right"><button type="button" className={btn.secondary} aria-expanded={open === b.bap_id} onClick={() => setOpen(open === b.bap_id ? '' : b.bap_id)}>{open === b.bap_id ? 'Hide' : 'View'}</button></td>
                        </tr>
                        {open === b.bap_id && (
                          <tr><td colSpan={4}>
                            <dl className="grid gap-2 sm:grid-cols-2">{b.list.map((e, i) => <div key={`${e.code}-${i}`} className="min-w-0"><dt className="text-[12px] text-[#6B5440]">{e.code}</dt><dd className="break-all text-[13px] text-[#352414]">{e.value || '—'}</dd></div>)}</dl>
                          </td></tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          {d.log.length > 0 && (
            <Section title="Recent changes">
              <ul className="space-y-2 text-[13px] text-[#352414]">
                {d.log.map((l) => <li key={l.at}><b>{l.at.slice(0, 16).replace('T', ' ')} UTC</b>, user {l.by ?? '?'}: {l.changes.map((c) => `${LABELS[c.field] || c.field} ${c.from || 'empty'} → ${c.to || 'empty'}`).join('; ')}</li>)}
              </ul>
            </Section>
          )}
        </>
      )}
    </div>
  );
}
