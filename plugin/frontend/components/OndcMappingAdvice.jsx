import React, { useState } from 'react';
import { notify } from '../host';
import { ondcAdviceApi, ondcErrorMessage, useOndcQuery } from '../api';
import { Badge, ErrorNote, Section, btn } from './ondcUi';

/*
 * What the site's tables offer that the data mapping does not use yet, and values in it that cannot
 * work. Nothing is applied until an admin picks it. Shows nothing when there is nothing to improve.
 */
const AdviceList = ({ items, onDone }) => {
  const [picked, setPicked] = useState(() => items.filter((i) => i.fix).map((i) => i.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggle = (id) => setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const all = picked.length === items.length;
  const apply = async () => {
    if (!window.confirm(`Apply ${picked.length} change(s) to the data mapping?\n\nThe ONDC catalogue and new ONDC orders follow them at once. The old mapping is kept as ondc.mapping.json.bak.`)) return;
    setBusy(true);
    setError('');
    try {
      await ondcAdviceApi.apply(picked);
      notify({ type: 'success', title: 'Mapping updated', text: `${picked.length} change(s) applied` });
      onDone();
    } catch (err) {
      setError(ondcErrorMessage(err));
      setBusy(false);
    }
  };
  return (
    <Section title="Mapping improvements" subtitle="Found in your tables and not used yet. Your tables are only read; the changes go into the plugin's mapping.">
      <ul className="divide-y divide-[#EAE0CE]">
        {items.map((i) => (
          <li key={i.id}>
            <label className="flex cursor-pointer items-start gap-3 py-2.5">
              <input type="checkbox" className="mt-1" checked={picked.includes(i.id)} disabled={busy} onChange={() => toggle(i.id)} />
              <span className="min-w-0">
                <span className="text-[13.5px] font-semibold text-[#352414]">{i.title}{i.fix && <Badge tone="red" className="ml-2">Problem</Badge>}</span>
                <span className="block break-words text-[12.5px] text-[#6B5440]">{i.detail}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {error && <ErrorNote className="mt-3">{error}</ErrorNote>}
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className={btn.primary} disabled={busy || !picked.length} onClick={apply}>{busy ? 'Applying…' : `Apply selected (${picked.length})`}</button>
        <button type="button" className={btn.secondary} disabled={busy} onClick={() => setPicked(all ? [] : items.map((i) => i.id))}>{all ? 'Select none' : 'Select all'}</button>
      </div>
    </Section>
  );
};

export function OndcMappingAdvice({ onApplied }) {
  const query = useOndcQuery('mapping-advice', ondcAdviceApi.get);
  const items = query.data?.items || [];
  if (query.isError) return <ErrorNote>Could not check the mapping: {ondcErrorMessage(query.error)}</ErrorNote>;
  if (!items.length) return null;
  return <AdviceList key={items.map((i) => i.id).join()} items={items} onDone={() => { query.refetch(); onApplied(); }} />;
}
