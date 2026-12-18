'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const MARKER = 'STORYFORGE_CONTINUITY_TEST_FIX_V1';

function replaceExactly(source, oldText, newText, label) {
  if (source.includes(MARKER)) return source;
  const first = source.indexOf(oldText);
  if (first < 0) throw new Error(`Could not find ${label}. No files were changed.`);
  if (source.indexOf(oldText, first + oldText.length) >= 0) {
    throw new Error(`Found duplicate ${label}. No files were changed.`);
  }
  return source.slice(0, first) + newText + source.slice(first + oldText.length);
}

function atomicWrite(file, content) {
  const temp = `${file}.continuity-test-fix-tmp`;
  fs.writeFileSync(temp, content, 'utf8');
  fs.renameSync(temp, file);
}

function apply(root = ROOT) {
  const htmlFile = path.join(root, 'public', 'studio.html');
  const testFile = path.join(root, 'tests', 'frontend-contract.test.js');

  for (const file of [htmlFile, testFile]) {
    if (!fs.existsSync(file)) throw new Error(`Required file is missing: ${path.relative(root, file)}`);
  }

  const oldHtml = fs.readFileSync(htmlFile, 'utf8');
  const oldTest = fs.readFileSync(testFile, 'utf8');

  const oldCopy = '<p class="genre-help">Choose one 4-, 8-, or 12-second clip. Longer multi-clip story assembly is not connected yet.</p>';
  const newCopy = '<p class="genre-help">Choose a 4-, 8-, or 12-second scene clip. StoryForge can combine completed scenes into one MP4 movie.</p>';

  const oldAssertion = 'assert.match(studioHtml, /Longer multi-clip story assembly is not connected yet/);';
  const newAssertion = 'assert.match(studioHtml, /StoryForge can combine completed scenes into one MP4 movie/);';

  if (oldHtml.includes(MARKER) && oldTest.includes(MARKER)) {
    return { changed: false, message: 'Continuity test fix is already installed.' };
  }

  let nextHtml = oldHtml;
  let nextTest = oldTest;

  if (!oldHtml.includes(MARKER)) {
    nextHtml = replaceExactly(oldHtml, oldCopy, newCopy, 'outdated Studio help text');
    nextHtml = nextHtml.replace('</body>', `<!-- ${MARKER} -->\n</body>`);
  }
  if (!oldTest.includes(MARKER)) {
    nextTest = replaceExactly(oldTest, oldAssertion, newAssertion, 'outdated frontend contract assertion');
    nextTest = nextTest.replace(
      "const productionJs = read('public/production.js');",
      `const productionJs = read('public/production.js');\n// ${MARKER}: assertion tracks the supported MP4 assembly workflow.`
    );
  }

  // Validate the modified test syntax before writing either file.
  new Function(nextTest);
  atomicWrite(htmlFile, nextHtml);
  atomicWrite(testFile, nextTest);

  return { changed: true, files: ['public/studio.html', 'tests/frontend-contract.test.js'] };
}

if (require.main === module) {
  try {
    const result = apply();
    console.log(`[StoryForge] ${result.message || 'Continuity test fix installed.'}`);
  } catch (error) {
    console.error(`[StoryForge] Fix stopped safely: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { apply };
