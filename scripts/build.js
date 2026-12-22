'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Publish the public site only. Never copy migrations, function code, tests, or configuration.
const publicFiles = ['index.html','admin','assets','bin-cleaning-charleston','trash-can-valet-charleston',
  'blog','faq','reviews','logo-nav.jpg','og-social-preview.jpg','robots.txt','sitemap.xml','llms.txt'];

for (const entry of publicFiles) {
  fs.cpSync(entry, path.join('dist', entry), { recursive: true });
}
for (const area of ['dist', 'netlify/functions']) {
  for (const file of fs.readdirSync(area, { recursive: true })) {
    const filename = path.join(area, file);
    if (file.endsWith('.js')) new vm.Script(fs.readFileSync(filename, 'utf8'), { filename });
    if (!file.endsWith('.html')) continue;
    const html = fs.readFileSync(filename, 'utf8');
    for (const [, attr, source] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (attr.includes('application/ld+json')) JSON.parse(source);
      else if (!attr.includes('src=')) new vm.Script(source, { filename });
    }
  }
}
console.log('Public assets, structured data and JavaScript checked.');
