/**
 * Take the ONDC plugin out of this website: the same as Settings → Uninstall ONDC in the console.
 * Run it from the backend folder:
 *
 *   node src/plugins/ondc/scripts/uninstall.js
 *
 * It lists everything that would be removed and does it only after you type REMOVE:
 *   1. a copy of all ONDC data (SQL), the plugin .env and the data mapping, saved to <backend>/ondc-removed-<time>/
 *   2. the plugin's own ondcp_* tables and views
 *   3. the lines the setup added to your files, the files it generated, the plugin folders and the ONDC setup folder
 * Your own tables and code are never touched. If your code still uses the plugin somewhere the setup did not add,
 * nothing is removed and that place is named. See install/removal.js.
 */
const readline = require('readline');
const removal = require('../install/removal');

const ask = async (question) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((done) => rl.question(question, done));
  rl.close();
  return answer.trim();
};

const main = async () => {
  const { pool } = require('../db'); // eslint-disable-line global-require
  const p = await removal.plan(pool);
  const fmt = (n) => Number(n || 0).toLocaleString('en-IN');

  console.log(`\nProject: ${p.root}\n`);
  console.log(`Database: ${p.data.tables.length} ONDC table(s), ${fmt(p.data.rows)} row(s)${p.data.views.length ? `, ${p.data.views.length} view(s)` : ''}`);
  p.data.tables.forEach((t) => console.log(`  ${t.name.padEnd(28)} ${fmt(t.rows)}`));
  console.log('\nCode:');
  p.code.edited.forEach((e) => console.log(`  take ${e.lines} line(s) out of  ${e.file}`));
  p.code.created.forEach((f) => console.log(`  delete                   ${f}`));
  p.code.folders.forEach((f) => console.log(`  delete folder            ${f}`));
  if (p.code.setup) console.log(p.code.setup.keep ? `  keep the ONDC setup folder (${p.code.setup.keep})` : '  delete folder            ONDC (the setup folder)');
  if (p.shared_with.length) console.log(`  keep the plugin loaders: other plugins use them (${p.shared_with.join(', ')})`);

  if (p.blockers.length) {
    console.log(`\nNot removed:\n  ${p.blockers.join('\n  ')}`);
    return pool.end();
  }
  console.log('\nA copy of the data, the plugin .env and the mapping is saved first. Your own tables and code stay as they are.');
  if (await ask('\nType REMOVE to remove ONDC, anything else to stop: ') !== 'REMOVE') {
    console.log('Stopped. Nothing was removed.');
    return pool.end();
  }

  const dir = await removal.backup(pool, p);
  console.log(`\nSaved: ${dir}`);
  const data = await removal.removeData(pool, p);
  console.log(`Removed ${data.tables} table(s) and ${data.views} view(s).`);
  await pool.end();
  const { notes } = removal.removeCode(p, { log: (line) => console.log(`  ${line}`) });
  notes.forEach((n) => console.log(`  note: ${n}`));

  const pkgs = p.code.packages || [];
  if (pkgs.length) {
    console.log('\nPackages the setup added (left in place: other code may use them now). To remove them:');
    const byApp = {};
    pkgs.forEach((x) => { const k = `${x.app}|${x.tool || 'npm'}`; (byApp[k] = byApp[k] || []).push(x.name); });
    Object.entries(byApp).forEach(([k, names]) => { const [app, tool] = k.split('|'); console.log(`  cd ${app} && ${tool === 'npm' ? 'npm uninstall' : `${tool} remove`} ${names.join(' ')}`); });
  }
  console.log('\nDone. Restart your backend and admin panel.');
  return undefined;
};

main().catch((err) => {
  console.error(`Not removed: ${err.message}`);
  process.exit(1);
});
