// A stand-in for the platform's native packer (deploy-tool.test.mjs). Its "archive" is JSON of { files: { path: text } }.
// It records the platform names in its environment to FAKE_PM_LOG and prints its token, so a test sees what reached it
// and that the tool cut it. Synthetic values only; it contacts no server.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const [command, ...rest] = process.argv.slice(2);
const flag = (name) => rest.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const args = command === 'export' ? rest.slice(1) : rest;
appendFileSync(process.env.FAKE_PM_LOG, `${JSON.stringify({ command, args,
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(ELMA|DEPLOY_|PACKER_)/i.test(key))) })}\n`);
const write = (dir, files) => {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
};
const read = (dir) => {
  const files = {};
  const walk = (path) => { for (const name of readdirSync(path)) { const full = join(path, name);
    if (statSync(full).isDirectory()) walk(full); else files[relative(dir, full).replaceAll('\\', '/')] = readFileSync(full, 'utf8'); } };
  walk(dir);
  return files;
};
const out = flag('out');
if (command === 'export') {
  const code = flag('code');
  // FAKE_PM_AUTHOR: '1' — every server holds the Solution as its author (settings.locked: false), or one server's host; any
  // value gives the Solution a form under widgets/, and a server that is not its author says settings.locked: true.
  const author = process.env.FAKE_PM_AUTHOR ? { settings: [ '1', process.env.PACKER_HOST ].includes(process.env.FAKE_PM_AUTHOR)
    ? { locked: false, isAuthor: true } : { locked: true, isAuthor: false } } : {};
  // FAKE_PM_STATE: a file of { host: { path: text } }, what that server holds besides or instead of the files below.
  const held = process.env.FAKE_PM_STATE ? JSON.parse(readFileSync(process.env.FAKE_PM_STATE, 'utf8'))[process.env.PACKER_HOST] ?? {} : {};
  write(out, { 'package.json': JSON.stringify({ code, ...author, solution: { code, token: `SOLUTIONtoken-${process.env.PACKER_HOST.length}-synthetic` } }),
    'objects/form.json': JSON.stringify({ from: process.env.PACKER_HOST }),
    ...(process.env.FAKE_PM_AUTHOR ? { 'widgets/entities/app/creation_form.client.ts': `// from ${process.env.PACKER_HOST}
` } : {}), ...held });
  process.stdout.write(`exported ${code} from ${process.env.PACKER_HOST} with ${process.env.PACKER_TOKEN}\n`);
  if (process.env.FAKE_PM_FAIL) process.exit(1); // a packer that wrote the package and then failed (a timeout, say)
} else if (command === 'pack') {
  writeFileSync(out, JSON.stringify({ files: read(flag('src')) }));
} else if (command === 'unpack') {
  write(out, JSON.parse(readFileSync(flag('src'), 'utf8')).files);
} else process.exit(2);
