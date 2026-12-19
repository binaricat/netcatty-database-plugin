import ts from 'typescript';
import { access, readdir, readFile } from 'node:fs/promises';

// Ensure legacy free-form stylesheet has been removed.
let styleExists = true;
try {
  await access('src/style.css');
} catch {
  styleExists = false;
}
if (styleExists) {
  throw new Error('src/style.css must not exist in SDK v2 semantic plugins');
}

const files = (await readdir('src', { recursive: true })).filter((file) => file.endsWith('.tsx'));
for (const file of files) {
  const source = ts.createSourceFile(file, await readFile('src/' + file, 'utf8'), ts.ScriptTarget.Latest, true);
  function check(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (/^[a-z]/.test(node.tagName.getText())) {
        throw new Error(`${file} uses an HTML element <${node.tagName.getText()}>`);
      }
      for (const prop of node.attributes.properties) {
        const name = prop.name?.getText();
        if (['className', 'style', 'dangerouslySetInnerHTML'].includes(name)) {
          throw new Error(`${file} uses a browser-only attribute "${name}"`);
        }
      }
    }
    ts.forEachChild(node, check);
  }
  check(source);
}
console.log(`Checked ${files.length} native semantic v2 view modules (zero HTML/CSS)`);
