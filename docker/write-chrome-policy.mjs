import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const blocked = JSON.parse(readFileSync('/app/blocked-extensions.json', 'utf8'));
const settings = {};
for (const ext of blocked) settings[ext.id] = { installation_mode: 'blocked' };
mkdirSync('/etc/opt/chrome/policies/managed', { recursive: true });
writeFileSync(
  '/etc/opt/chrome/policies/managed/browser-box.json',
  JSON.stringify({ ExtensionSettings: settings }, null, 2) + '\n',
);
