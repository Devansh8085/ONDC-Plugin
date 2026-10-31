import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, Database, Download,
  KeyRound, Link2, Play, RefreshCw, Rocket, ShieldCheck, Sparkles, Table2, Terminal, Wand2, XCircle
} from 'lucide-react';
import { ondcInstallApi, ondcErrorMessage } from '../api';
import { notify } from '../host';
import { markSetupComplete } from '../setupState';
import { OndcPageHeader } from './OndcPageHeader';
import { Badge, Card, ErrorNote, Note, Section, Spinner, btn, cn } from './ondcUi';
import { ONDC_BASE } from './constants';
import { OndcMappingPage } from './OndcMappingPage';

/*
 * First-run setup for the ONDC plugin, in five steps (everything that needs fixing is fixed here):
 *   1 Environment     the .env block to paste, then a check of what the backend actually has
 *   2 Database        the website's tables against what the plugin's SQL needs
 *   3 Data mapping    only when step 2 fails: tell the plugin where the site's data lives (no database changes)
 *   4 MetaConsole AI  or instead: MetaConsole AI drafts additive SQL; the admin reviews and applies it
 *   5 Finish
 * Nothing changes the database without a click on Apply, and the server re-checks every statement.
 */

const STEPS = [
  { key: 'env', label: 'Environment', hint: 'Credentials in .env', icon: KeyRound },
  { key: 'db', label: 'Database', hint: 'Tables & columns', icon: Database },
  { key: 'map', label: 'Data mapping', hint: 'Only if your tables differ', icon: Link2 },
  { key: 'ai', label: 'MetaConsole AI', hint: 'Or change the database', icon: Sparkles },
  { key: 'done', label: 'Finish', icon: Rocket, hint: 'Go to the console' }
];

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const a = document.createElement('textarea');
    a.value = text;
    document.body.appendChild(a);
    a.select();
    document.execCommand('copy');
    a.remove();
  }
  notify({ type: 'success', title: 'Copied', text: 'Paste it into backend/src/plugins/ondc/.env' });
};

const downloadText = (name, text) => {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
};

/* ---------- shared bits ---------- */

const Stepper = ({ current, done }) => (
  <ol className="grid grid-cols-2 lg:grid-cols-5 gap-3">
    {STEPS.map((s, i) => {
      const Icon = s.icon;
      const isDone = done.includes(s.key);
      const isCur = current === s.key;
      return (
        <li key={s.key} className={cn('o-card flex items-center gap-3 px-4 py-3.5 transition', isCur && '!border-[#C20018] shadow-[0_14px_30px_-20px_rgba(194,0,24,0.7)]')}>
          <span className={cn('o-ico !w-10 !h-10', isDone ? 'ok' : isCur ? '' : 'neu')}>
            {isDone ? <Check size={18} strokeWidth={3} /> : <Icon size={18} />}
          </span>
          <span className="min-w-0">
            <span className="block text-[10.5px] font-bold uppercase tracking-[0.16em] text-[#A8957F]">Step {i + 1}</span>
            <span className={cn('block text-[14px] font-bold truncate', isCur ? 'text-[#C20018]' : 'text-[#352414]')}>{s.label}</span>
            <span className="block text-[11.5px] text-[#6B5440] truncate">{s.hint}</span>
          </span>
        </li>
      );
    })}
  </ol>
);

const STATE_BADGE = {
  ok: ['green', 'Set'], missing: ['red', 'Missing'], invalid: ['red', 'Invalid'],
  restart: ['amber', 'Restart needed'], empty: ['gray', 'Optional']
};

const Footer = ({ children }) => (
  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">{children}</div>
);

const CodeBlock = ({ text, className = '' }) => (
  <pre className={cn('rounded-2xl bg-[#24170B] text-[#F4EEE4] p-4 sm:p-5 text-[12px] leading-[1.7] overflow-auto font-mono', className)}>{text}</pre>
);

/* ---------- step 1: environment ---------- */

function EnvStep({ onNext }) {
  const [template, setTemplate] = useState('');
  const [generated, setGenerated] = useState(false);
  const [env, setEnv] = useState(null);
  const [busy, setBusy] = useState('template'); // the template loads on mount
  const [error, setError] = useState('');
  const [open, setOpen] = useState(() => new Set());

  const loadTemplate = async (generateKeys = false) => {
    setBusy(generateKeys ? 'keys' : 'template');
    try {
      const r = await ondcInstallApi.template(generateKeys);
      setTemplate(r.template);
      setGenerated(r.generated_keys);
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not load the template.'));
    } finally {
      setBusy('');
    }
  };

  const check = async () => {
    setBusy('check');
    setError('');
    try {
      const r = await ondcInstallApi.env();
      setEnv(r);
      setOpen(new Set(r.groups.filter((g) => g.vars.some((v) => v.required && ['missing', 'invalid'].includes(v.state))).map((g) => g.key)));
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not check the backend.'));
    } finally {
      setBusy('');
    }
  };

  useEffect(() => { loadTemplate(false); }, []);

  const generateKeys = () => {
    if (!window.confirm('Fill the template with a brand-new keypair?\n\nOnly for a node that is not registered with ONDC yet. If you already registered public keys, keep the ones you have — new keys would break your registration.')) return;
    loadTemplate(true);
  };

  const toggle = (key) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  return (
    <div className="space-y-5">
      <Section icon={Terminal} title="Configure plugin environment (.env)"
        subtitle="Save this into the plugin's dedicated .env file (backend/src/plugins/ondc/.env), fill the values marked *, and restart the backend."
        actions={(
          <>
            <button type="button" className={btn.secondary} onClick={generateKeys} disabled={busy === 'keys'}>
              <KeyRound size={14} /> {busy === 'keys' ? 'Generating…' : 'Fill in new keys'}
            </button>
            <button type="button" className={btn.secondary} onClick={() => downloadText('ondc.env', template)} disabled={!template}>
              <Download size={14} /> Download
            </button>
            <button type="button" className={btn.primary} onClick={() => copyText(template)} disabled={!template}>
              <Copy size={14} /> Copy to clipboard
            </button>
          </>
        )}>
        {generated && (
          <Note tone="warn" icon={AlertTriangle} className="mb-4">
            The template now holds a <b>new private key</b>. Save it into the plugin's .env file now — it is not saved anywhere else. Register the two PUBLIC keys in the ONDC portal.
          </Note>
        )}
        {template ? <CodeBlock text={template} className="max-h-[380px]" />
          : busy === 'template' || busy === 'keys' ? <Spinner label="Loading the template…" />
          : (
            <Note tone="error" icon={AlertTriangle}>
              Couldn’t load the template — the backend may be restarting.{' '}
              <button type="button" className="font-bold underline" onClick={() => loadTemplate(false)}>Try again</button>
            </Note>
          )}
      </Section>

      <Section icon={ShieldCheck} title="Check plugin environment"
        subtitle={env?.env_file?.path ? `Reads ${env.env_file.path} and the running server. Secret values are never shown.` : 'Reads the plugin .env file and the running server. Secret values are never shown.'}
        actions={(
          <button type="button" className={btn.primary} onClick={check} disabled={busy === 'check'}>
            <RefreshCw size={14} className={busy === 'check' ? 'animate-spin' : ''} /> {busy === 'check' ? 'Checking…' : env ? 'Check again' : 'Check plugin env'}
          </button>
        )}>
        {error && <ErrorNote className="mb-4">{error}</ErrorNote>}
        {!env && !error && (
          <p className="text-[13px] text-[#6B5440]">After you save .env, press <b>Check backend env</b>. Every required credential must be present and valid to continue.</p>
        )}
        {env && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[
                ['Set', env.totals.ok, 'ok'], ['Missing', env.totals.missing, env.totals.missing ? 'red' : 'neu'],
                ['Invalid', env.totals.invalid, env.totals.invalid ? 'red' : 'neu'], ['Needs restart', env.totals.restart, env.totals.restart ? 'gold' : 'neu']
              ].map(([label, value, tone]) => (
                <div key={label} className="o-dl-cell flex items-center gap-3">
                  <span className={cn('o-ico !w-9 !h-9', tone)}>{tone === 'ok' ? <CheckCircle2 size={16} /> : tone === 'red' ? <XCircle size={16} /> : tone === 'gold' ? <RefreshCw size={16} /> : <Check size={16} />}</span>
                  <span><span className="block font-display text-[24px] leading-none text-[#352414]">{value}</span><span className="text-[12px] text-[#6B5440]">{label}</span></span>
                </div>
              ))}
            </div>
            {!env.env_file.found && <Note tone="warn" icon={AlertTriangle}>No .env file at <code>{env.env_file.path}</code>. Values below come from the running process only.</Note>}
            {env.restart_needed && <Note tone="gold" icon={RefreshCw}>Some values are saved in .env but the running backend still has the old ones. Restart the backend so ONDC uses them.</Note>}
            {env.ready
              ? <Note tone="ok" icon={CheckCircle2}>Every required credential is present and valid.</Note>
              : <Note tone="error" icon={AlertTriangle}>Some required values are missing or invalid — fix them in .env and check again.</Note>}

            <div className="space-y-2">
              {env.groups.map((g) => {
                const bad = g.vars.filter((v) => v.required && ['missing', 'invalid'].includes(v.state)).length;
                const isOpen = open.has(g.key);
                return (
                  <div key={g.key} className="rounded-2xl border border-[#EAE0CE] overflow-hidden">
                    <button type="button" onClick={() => toggle(g.key)} className="w-full flex items-center gap-3 px-4 py-3 bg-[#FBF8F2] hover:bg-[#F4EEE4] transition text-left">
                      {isOpen ? <ChevronDown size={16} className="text-[#6B5440]" /> : <ChevronRight size={16} className="text-[#6B5440]" />}
                      <span className="flex-1 min-w-0">
                        <span className="block text-[13.5px] font-bold text-[#352414]">{g.title}</span>
                        <span className="block text-[12px] text-[#6B5440] truncate">{g.note}</span>
                      </span>
                      <Badge tone={bad ? 'red' : 'green'} dot>{bad ? `${bad} to fix` : 'All good'}</Badge>
                    </button>
                    {isOpen && (
                      <ul className="divide-y divide-dashed divide-[#EAE0CE]">
                        {g.vars.map((v) => {
                          const [tone, label] = STATE_BADGE[v.state];
                          return (
                            <li key={v.name} className="grid sm:grid-cols-[260px_minmax(0,1fr)_auto] gap-x-4 gap-y-1 items-center px-4 py-3">
                              <span className="font-mono text-[12.5px] font-semibold text-[#352414] break-all">{v.name}{v.required && <span className="text-[#C20018]"> *</span>}</span>
                              <span className="min-w-0 text-[12.5px] text-[#6B5440]">
                                {v.value && <span className="font-mono text-[#352414] break-all">{v.value}</span>}
                                {v.value && ' — '}{v.message}{v.hint && v.state !== 'ok' ? <span className="text-[#A8957F]"> {v.hint}</span> : null}
                              </span>
                              <Badge tone={tone} dot className="justify-self-start sm:justify-self-end">{label}</Badge>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Section>

      <Footer>
        <span className="text-[12.5px] text-[#6B5440]">{env?.ready ? 'Credentials look good.' : 'You can come back to this step any time.'}</span>
        <div className="flex gap-2">
          {!env?.ready && <button type="button" className={btn.secondary} onClick={onNext}>Continue anyway</button>}
          <button type="button" className={btn.primary} onClick={onNext} disabled={!env?.ready}>Next: database <ChevronRight size={15} /></button>
        </div>
      </Footer>
    </div>
  );
}

/* ---------- step 2: database ---------- */

function SchemaReport({ schema }) {
  const [showSoft, setShowSoft] = useState(false);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[
          ['Tables checked', schema.totals.tables, 'neu', Table2],
          ['Match', schema.totals.ok, 'ok', CheckCircle2],
          ['Blocking issues', schema.totals.blocking, schema.totals.blocking ? 'red' : 'neu', XCircle]
        ].map(([label, value, tone, Icon]) => (
          <div key={label} className="o-dl-cell flex items-center gap-3">
            <span className={cn('o-ico !w-9 !h-9', tone)}><Icon size={16} /></span>
            <span><span className="block font-display text-[24px] leading-none text-[#352414]">{value}</span><span className="text-[12px] text-[#6B5440]">{label}</span></span>
          </div>
        ))}
      </div>

      <div className="rounded-2xl border border-[#EAE0CE] overflow-hidden">
        <table className="o-tbl">
          <thead><tr><th>Table</th><th>What the plugin uses it for</th><th>Result</th></tr></thead>
          <tbody>
            {schema.tables.map((t) => (
              <tr key={t.name}>
                <td className="align-top">
                  <span className="font-mono text-[12.5px] font-bold text-[#352414]">{t.name}</span>
                  {t.optional && <Badge tone="gray" className="ml-2 !h-5 !text-[10.5px]">optional</Badge>}
                </td>
                <td className="align-top text-[12.5px] text-[#6B5440] min-w-[220px]">
                  {t.purpose}
                  {t.missing.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {t.missing.map((c) => <span key={c} className="o-badge b-bad !h-6 font-mono !text-[11px]">{c}</span>)}
                    </div>
                  )}
                  {t.problems.map((p) => <p key={p} className="mt-1.5 text-[12px] text-[#B91C1C]">• {p}</p>)}
                  {showSoft && t.missing_soft.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {t.missing_soft.map((c) => <span key={c} className="o-badge b-warn !h-6 font-mono !text-[11px]">{c}</span>)}
                    </div>
                  )}
                </td>
                <td className="align-top whitespace-nowrap">
                  {t.ok
                    ? <Badge tone="green" dot>Matches</Badge>
                    : <Badge tone={t.optional ? 'amber' : 'red'} dot>{t.exists ? `${t.missing.length + t.problems.length} issue(s)` : 'Missing'}</Badge>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {schema.tables.some((t) => t.missing_soft.length) && (
        <button type="button" className="text-[12.5px] font-semibold text-[#C20018] hover:underline" onClick={() => setShowSoft((s) => !s)}>
          {showSoft ? 'Hide' : 'Show'} optional columns that are missing (they only mean placeholder values in the catalogue)
        </button>
      )}
    </div>
  );
}

function DbStep({ onBack, onNext, onAi, onMap, schema, setSchema }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const check = async () => {
    setBusy('check');
    setError('');
    try {
      setSchema(await ondcInstallApi.schema());
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not read the database structure.'));
    } finally {
      setBusy('');
    }
  };

  const migrate = async () => {
    setBusy('migrate');
    setError('');
    try {
      const r = await ondcInstallApi.migrate();
      setSchema(r.schema);
      notify({ type: 'success', title: 'Plugin tables', text: r.applied.length ? `Applied ${r.applied.join(', ')}` : 'Already up to date' });
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not create the plugin tables.'));
    } finally {
      setBusy('');
    }
  };

  useEffect(() => { if (!schema) check(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const hostOk = schema && schema.totals.blocking === 0;

  return (
    <div className="space-y-5">
      <Section icon={Database} title="Website database"
        subtitle={schema?.database ? <>Checking <b className="font-mono">{schema.database}</b> against every table and column the plugin’s SQL uses.</> : 'Checking every table and column the plugin’s SQL uses.'}
        actions={(
          <button type="button" className={btn.secondary} onClick={check} disabled={busy === 'check'}>
            <RefreshCw size={14} className={busy === 'check' ? 'animate-spin' : ''} /> Check again
          </button>
        )}>
        {error && <ErrorNote className="mb-4">{error}</ErrorNote>}
        {schema?.connector === 'mapping' && (
          schema.mapping.ok
            ? <Note tone="ok" icon={CheckCircle2} className="mb-4">Connected through your <button type="button" onClick={onMap} className="underline font-semibold">data mapping</button>: the plugin reads and writes your own tables as they are, so the standard layout below does not apply.</Note>
            : <Note tone="error" icon={AlertTriangle} className="mb-4">Your data mapping has {schema.mapping.errors.length} error(s). <button type="button" onClick={onMap} className="underline font-semibold">Fix the mapping</button></Note>
        )}
        {!schema ? <Spinner label="Reading the database structure…" /> : <SchemaReport schema={schema} />}
      </Section>

      {schema && (
        <Section icon={Table2} title="Plugin tables" subtitle="The ONDC tables the plugin creates for itself (orders, issues, logs, settlements…).">
          {schema.plugin.ok ? (
            <Note tone="ok" icon={CheckCircle2}>All plugin tables are in place.</Note>
          ) : (
            <div className="space-y-3">
              <Note tone="warn" icon={AlertTriangle}>
                Missing: {[...schema.plugin.missing_tables, ...schema.plugin.missing_columns].join(', ')}.
              </Note>
              <button type="button" className={btn.primary} onClick={migrate} disabled={busy === 'migrate'}>
                <Play size={14} /> {busy === 'migrate' ? 'Creating…' : 'Create plugin tables now'}
              </button>
            </div>
          )}
        </Section>
      )}

      {schema && !hostOk && (
        <Card className="relative overflow-hidden p-6 sm:p-7 !bg-gradient-to-br from-[#C20018] to-[#8A0012] !border-[#C20018] text-white">
          <div className="relative flex flex-col lg:flex-row lg:items-center gap-5">
            <span className="o-ico dark !w-14 !h-14 ring-1 ring-white/15"><Link2 size={24} /></span>
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#F7EFD9]">Recommended · no database changes</p>
              <h3 className="mt-1 font-display text-[24px] leading-tight">Map your data</h3>
              <p className="mt-1.5 text-[13px] text-white/80 max-w-2xl">
                Tell the plugin where your products, stock and orders live. Your tables and code stay exactly as they are; MetaConsole AI can draft the mapping for you.
              </p>
            </div>
            <button type="button" onClick={onMap} className="o-btn !bg-white !text-[#C20018] hover:!bg-[#FBEAEC] flex-shrink-0">
              <Link2 size={16} /> Map my data
            </button>
          </div>
        </Card>
      )}

      {schema && !hostOk && (
        <Card className="relative overflow-hidden p-6 sm:p-7 !bg-gradient-to-br from-[#352414] to-[#24170B] !border-[#352414] text-white">
          <div className="absolute -right-10 -top-10 w-48 h-48 rounded-full bg-[#C20018]/30 blur-3xl" aria-hidden="true" />
          <div className="relative flex flex-col lg:flex-row lg:items-center gap-5">
            <span className="o-ico dark !w-14 !h-14 ring-1 ring-white/15"><Wand2 size={24} /></span>
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#C2A14A]">The structure does not match</p>
              <h3 className="mt-1 font-display text-[24px] leading-tight">Or change the database with MetaConsole AI</h3>
              <p className="mt-1.5 text-[13px] text-white/75 max-w-2xl">
                MetaConsole AI reads your table structure (never your data) and drafts SQL that adds what the plugin needs — new columns, mirrored columns or mapping views — without touching what your website already uses. You review every statement before anything runs.
              </p>
            </div>
            <button type="button" onClick={onAi} className="o-btn !bg-[#C20018] hover:!bg-[#A80015] text-white flex-shrink-0">
              <Sparkles size={16} /> Fix with MetaConsole AI
            </button>
          </div>
        </Card>
      )}

      <Footer>
        <button type="button" className={btn.secondary} onClick={onBack}>Back</button>
        <button type="button" className={btn.primary} onClick={onNext} disabled={!schema?.ready}>Next: finish <ChevronRight size={15} /></button>
      </Footer>
    </div>
  );
}

/* ---------- step 3: MetaConsole AI ---------- */

function AiStep({ onBack, onFixed, setSchema }) {
  const [aiStatus, setAiStatus] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [notes, setNotes] = useState('');
  const [plan, setPlan] = useState(null);
  const [picked, setPicked] = useState([]);
  const [manualSql, setManualSql] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const loadStatus = async () => {
    setLoadingStatus(true);
    try {
      const res = await ondcInstallApi.aiStatus();
      setAiStatus(res);
    } catch {
      // ignore
    } finally {
      setLoadingStatus(false);
    }
  };

  useEffect(() => {
    loadStatus();
  }, []);

  const start = async () => {
    setBusy('ai');
    setError('');
    setResult(null);
    try {
      const r = await ondcInstallApi.propose({ notes });
      setPlan(r);
      setPicked(r.statements.filter((s) => s.allowed).map((s) => s.id));
    } catch (err) {
      setError(ondcErrorMessage(err, 'MetaConsole AI could not finish.'));
    } finally {
      setBusy('');
    }
  };

  const addManual = async () => {
    const list = manualSql.split(/;\s*\n|;\s*$/).map((s) => s.trim()).filter(Boolean);
    if (!list.length) return;
    setBusy('check');
    try {
      const r = await ondcInstallApi.checkSql(list);
      const base = plan || { provider: 'manual', model: '', summary: 'SQL you pasted.', strategy: '', statements: [], manual_steps: [] };
      const nextId = base.statements.reduce((m, s) => Math.max(m, s.id), 0);
      const added = r.statements.map((s, i) => ({ id: nextId + i + 1, sql: s.sql, purpose: 'Added by you', allowed: s.ok, kind: s.kind || null, reason: s.reason || null }));
      setPlan({ ...base, statements: [...base.statements, ...added] });
      setPicked((prev) => [...prev, ...added.filter((s) => s.allowed).map((s) => s.id)]);
      setManualSql('');
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not check that SQL.'));
    } finally {
      setBusy('');
    }
  };

  const selected = useMemo(() => (plan?.statements || []).filter((s) => s.allowed && picked.includes(s.id)), [plan, picked]);
  const sqlText = selected.map((s) => `-- ${s.purpose}\n${s.sql};`).join('\n\n');

  const apply = async () => {
    if (!selected.length) return;
    if (!window.confirm(`Run ${selected.length} statement(s) on the live database?\n\nThey only ADD columns, indexes, tables or views, but take a database backup first if this is production.`)) return;
    setBusy('apply');
    setError('');
    try {
      const r = await ondcInstallApi.applySql(selected.map((s) => s.sql));
      setResult(r);
      setSchema(r.schema);
      if (!r.failed && r.schema.ready) notify({ type: 'success', title: 'Database ready', text: 'The structure now matches the plugin.' });
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not apply the statements.'));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="space-y-5">
      <Section icon={Sparkles} title="MetaConsole AI" subtitle="Drafts the SQL that makes your database fit the plugin. You approve every statement.">
        <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] gap-6">
          <div className="space-y-4">
            {aiStatus?.configured ? (
              <div className="rounded-2xl border border-[#DCCDB4] bg-[#FBF8F2] px-4 py-3 flex items-center justify-between">
                <span className="text-[13px] font-medium text-[#352414]">MetaConsole AI Engine</span>
                <Badge tone="ok">Ready</Badge>
              </div>
            ) : !loadingStatus ? (
              <Note tone="warn" icon={AlertTriangle}>
                MetaConsole AI is not configured on the server. Please check the server configuration.
              </Note>
            ) : null}

            <label className="block">
              <span className="text-[12.5px] font-bold text-[#352414]">Notes for the AI <span className="font-normal text-[#A8957F]">(optional)</span></span>
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className="o-inp !h-auto py-2.5 mt-1.5"
                placeholder="e.g. our product name column is called 'name', variants live in 'product_skus'…" />
            </label>

            <button type="button" className="o-btn o-btn-p w-full" onClick={start} disabled={busy === 'ai'}>
              <Wand2 size={16} /> {busy === 'ai' ? 'MetaConsole AI is working…' : plan ? 'Run again' : 'Start MetaConsole AI'}
            </button>
          </div>

          <div className="space-y-3">
            <Note tone="sky" icon={ShieldCheck}>
              <b>How it stays safe</b>
              <ul className="mt-1 list-disc pl-4 space-y-0.5">
                <li>Runs securely on the server with zero client-side credential exposure.</li>
                <li>Analyzes database table and column structure only, never row data (customers, orders, or products).</li>
                <li>It may only <b>add</b>: columns, indexes, tables and views. DROP, DELETE, UPDATE, MODIFY and the like are refused by the server.</li>
                <li>Nothing runs until you tick the statements and press Apply.</li>
              </ul>
            </Note>
            <Note tone="gold" icon={AlertTriangle}>Take a database backup before applying changes to a live site.</Note>
          </div>
        </div>
      </Section>

      {busy === 'ai' && (
        <Card className="p-6 flex items-center gap-4">
          <span className="o-spin !w-6 !h-6" aria-hidden="true" />
          <div>
            <p className="font-display text-[18px] text-[#352414]">Reading your database structure…</p>
            <p className="text-[12.5px] text-[#6B5440]">MetaConsole AI is comparing your tables with what the plugin needs. This usually takes one to two minutes.</p>
          </div>
        </Card>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}

      {plan && (
        <Section icon={Wand2} title="Proposed fix"
          subtitle={plan.provider === 'manual' ? 'Statements you pasted.' : 'Drafted by MetaConsole AI. Review each statement.'}
          actions={(
            <>
              <button type="button" className={btn.secondary} onClick={() => copyText(sqlText)} disabled={!selected.length}><Copy size={14} /> Copy SQL</button>
              <button type="button" className={btn.secondary} onClick={() => downloadText('ondc-schema-fix.sql', sqlText)} disabled={!selected.length}><Download size={14} /> .sql</button>
            </>
          )}>
          <div className="space-y-4">
            {plan.summary && <p className="text-[14px] text-[#352414] leading-relaxed">{plan.summary}</p>}
            {plan.strategy && <Note tone="info">{plan.strategy}</Note>}

            <ul className="space-y-3">
              {plan.statements.map((s) => (
                <li key={s.id} className={cn('rounded-2xl border p-4', s.allowed ? (picked.includes(s.id) ? 'border-[#C20018]/40 bg-[#FFFBF8]' : 'border-[#EAE0CE]') : 'border-[#F5C2C2] bg-[#FDE8E8]/40')}>
                  <label className={cn('flex items-start gap-3', s.allowed && 'cursor-pointer')}>
                    <input type="checkbox" className="mt-1 w-4 h-4" disabled={!s.allowed} checked={s.allowed && picked.includes(s.id)}
                      onChange={(e) => setPicked((prev) => (e.target.checked ? [...prev, s.id] : prev.filter((id) => id !== s.id)))} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-[13.5px] font-semibold text-[#352414]">{s.purpose || `Statement ${s.id}`}</span>
                        {s.kind && <Badge tone={s.kind === 'view' ? 'sky' : s.kind === 'table' ? 'violet' : 'gold'}>{s.kind === 'add' ? 'adds to a table' : s.kind === 'table' ? 'new table' : 'view'}</Badge>}
                        {!s.allowed && <Badge tone="red" dot>Blocked</Badge>}
                      </span>
                      <CodeBlock text={s.sql} className="mt-2 !p-3 !text-[11.5px] max-h-56" />
                      {!s.allowed && <span className="block mt-2 text-[12px] text-[#B91C1C]">{s.reason}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>

            {plan.manual_steps.length > 0 && (
              <Note tone="warn" icon={AlertTriangle}>
                <b>Needs a person</b> — these cannot be done safely by the installer:
                <ol className="mt-1 list-decimal pl-4 space-y-1">{plan.manual_steps.map((m) => <li key={m} className="whitespace-pre-wrap">{m}</li>)}</ol>
              </Note>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <span className="text-[12.5px] text-[#6B5440]">{selected.length} of {plan.statements.filter((s) => s.allowed).length} allowed statement(s) selected</span>
              <button type="button" className="o-btn o-btn-p" onClick={apply} disabled={!selected.length || busy === 'apply'}>
                <Play size={15} /> {busy === 'apply' ? 'Applying…' : `Apply ${selected.length} statement(s)`}
              </button>
            </div>
          </div>
        </Section>
      )}

      <Section icon={Terminal} title="Or paste SQL yourself" subtitle="Checked against the same rules before it can be applied.">
        <textarea value={manualSql} onChange={(e) => setManualSql(e.target.value)} rows={4} spellCheck={false}
          className="o-inp !h-auto py-3 font-mono text-[12.5px]" placeholder="ALTER TABLE products ADD COLUMN ondc_domain ENUM('ONDC:RET12','ONDC:RET16') NULL;" />
        <div className="mt-3 flex justify-end">
          <button type="button" className={btn.secondary} onClick={addManual} disabled={!manualSql.trim() || busy === 'check'}>
            <ShieldCheck size={14} /> Check & add to the list
          </button>
        </div>
      </Section>

      {result && (
        <Section icon={result.failed ? XCircle : CheckCircle2} title="Result" subtitle={`${result.applied} statement(s) applied${result.failed ? ', then one failed — nothing after it ran.' : '.'}`}>
          <ul className="space-y-2">
            {result.results.map((r) => (
              <li key={r.sql} className="flex items-start gap-3">
                {r.ok ? <CheckCircle2 size={16} className="text-[#15803D] mt-0.5 flex-shrink-0" /> : <XCircle size={16} className="text-[#DC2626] mt-0.5 flex-shrink-0" />}
                <span className="min-w-0">
                  <code className="block text-[11.5px] text-[#352414] break-all">{r.sql}</code>
                  {r.error && <span className="block text-[12px] text-[#B91C1C] mt-0.5">{r.error}</span>}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-4">
            {result.schema.ready
              ? <Note tone="ok" icon={CheckCircle2}>The database now matches what the plugin needs.</Note>
              : <Note tone="warn" icon={AlertTriangle}>{result.schema.totals.blocking} table(s) still need attention{!result.schema.plugin.ok ? ' and the plugin tables are not created yet' : ''}. Go back to the database step to see what is left.</Note>}
          </div>
        </Section>
      )}

      <Footer>
        <button type="button" className={btn.secondary} onClick={onBack}>Back to database</button>
        <button type="button" className={btn.primary} onClick={onFixed} disabled={!result?.schema?.ready}>Next: finish <ChevronRight size={15} /></button>
      </Footer>
    </div>
  );
}

/* ---------- step 3: data mapping ---------- */

// The Mapping Studio inside the wizard: the site's tables are read as they are, nothing is altered.
function MapStep({ onBack, onNext, schema, setSchema }) {
  return (
    <div className="space-y-5">
      <OndcMappingPage onSchema={setSchema} />
      <Footer>
        <button type="button" className={btn.secondary} onClick={onBack}>Back</button>
        <button type="button" className={btn.primary} onClick={onNext} disabled={!schema?.ready}>
          {schema?.ready ? 'Next: finish' : 'Save a mapping without errors to continue'} <ChevronRight size={15} />
        </button>
      </Footer>
    </div>
  );
}

/* ---------- step 5: finish ---------- */

function DoneStep({ onBack, schema }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const finish = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await ondcInstallApi.complete();
      markSetupComplete(); // unlocks the rest of the console in the sidebar straight away
      notify({ type: 'success', title: 'ONDC is set up', text: r.env_ready ? 'Turn on ONDC_ENABLED when you are ready to go live.' : 'Some credentials are still missing — see the dashboard checklist.' });
      navigate(ONDC_BASE);
    } catch (err) {
      setError(ondcErrorMessage(err, 'Could not finish setup.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <Card className="relative overflow-hidden p-8 sm:p-10 text-center">
        <div className="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-[#C2A14A] via-[#C20018] to-[#352414]" aria-hidden="true" />
        <span className="o-ico ok mx-auto !w-16 !h-16 !rounded-2xl"><Rocket size={28} /></span>
        <h3 className="mt-5 font-display text-[30px] leading-tight text-[#352414]">The plugin is ready</h3>
        <p className="mt-2 text-[14px] text-[#6B5440] max-w-xl mx-auto">
          Credentials are in place and {schema?.database ? <b className="font-mono">{schema.database}</b> : 'the database'} matches what the ONDC plugin needs.
          Next: register with ONDC, then set <code className="font-mono text-[#C20018]">ONDC_ENABLED=true</code> and restart the backend.
        </p>
        {error && <ErrorNote className="mt-5 text-left">{error}</ErrorNote>}
        <div className="mt-7 flex flex-wrap justify-center gap-3">
          <button type="button" className="o-btn o-btn-g" onClick={onBack}>Back</button>
          <button type="button" className="o-btn o-btn-p" onClick={finish} disabled={busy}><CheckCircle2 size={16} /> {busy ? 'Finishing…' : 'Finish setup'}</button>
        </div>
      </Card>
    </div>
  );
}

/* ---------- page ---------- */

export function OndcInstallPage() {
  const [step, setStep] = useState('env');
  const [done, setDone] = useState([]);
  const [schema, setSchema] = useState(null);
  const [state, setState] = useState(null);

  useEffect(() => { ondcInstallApi.state().then(setState).catch(() => setState(null)); }, []);

  const go = (from, to) => {
    setDone((d) => (d.includes(from) ? d : [...d, from]));
    setStep(to);
    document.getElementById('admin-main')?.scrollTo({ top: 0, behavior: 'smooth' });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <div className="space-y-6">
      <OndcPageHeader title="Setup wizard"
        subtitle="Connect this website to the ONDC network: credentials, database check, and a data mapping or AI fix if the structure differs."
        actions={state?.completed_at ? <Link to={ONDC_BASE} className={btn.secondary}>Open dashboard</Link> : null} />

      {state && !state.completed_at && (
        <Note tone="gold" icon={AlertTriangle}>The rest of the ONDC console unlocks when you press <b>Finish setup</b> in the last step.</Note>
      )}

      {state?.completed_at && (
        <Note tone="ok" icon={CheckCircle2}>Setup was finished on {String(state.completed_at).slice(0, 10)}. Run it again any time to re-check credentials and the database.</Note>
      )}

      <Stepper current={step} done={done} />

      {step === 'env' && <EnvStep onNext={() => go('env', 'db')} />}
      {step === 'db' && (
        <DbStep schema={schema} setSchema={setSchema} onBack={() => setStep('env')}
          onNext={() => go('db', 'done')} onAi={() => go('db', 'ai')} onMap={() => go('db', 'map')} />
      )}
      {step === 'map' && <MapStep schema={schema} setSchema={setSchema} onBack={() => setStep('db')} onNext={() => go('map', 'done')} />}
      {step === 'ai' && <AiStep setSchema={setSchema} onBack={() => setStep('db')} onFixed={() => go('ai', 'done')} />}
      {step === 'done' && <DoneStep schema={schema} onBack={() => setStep('db')} />}
    </div>
  );
}
