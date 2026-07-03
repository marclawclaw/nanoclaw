/**
 * Structural guard for the PDF text-extraction tooling in the agent image.
 *
 * All agents can be handed PDFs (e.g. the admin group summarising school
 * bulletins arriving by email). Text extraction uses `pdftotext` from the
 * Debian `poppler-utils` package, installed into the base image via the
 * Dockerfile's apt block. A system binary installed by the Dockerfile is not
 * importable or typed — neither `tsc` nor a runtime import catches its removal,
 * and CI does not rebuild the image. This structural test stands in for that
 * build leg: it asserts the Dockerfile still installs `poppler-utils`.
 *
 * (Per docs/skill-guidelines.md: a Dockerfile-installed binary needs a
 * structural test asserting the install line, optionally backed by a
 * `<bin> --version` container probe.)
 */
import fs from 'fs';
import path from 'path';

import { describe, it, expect } from 'vitest';

function repoRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'container', 'Dockerfile'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('container/Dockerfile not found walking up from ' + __dirname);
}

describe('agent image PDF tooling', () => {
  it('Dockerfile installs poppler-utils (pdftotext) in the base apt layer', () => {
    const dockerfile = fs.readFileSync(path.join(repoRoot(), 'container', 'Dockerfile'), 'utf8');
    // Must appear inside an apt-get install block, not merely in a comment.
    const installBlocks = dockerfile.match(/apt-get install[\s\S]*?(?=&&\s*rm -rf|\n\n|$)/g) ?? [];
    const installed = installBlocks.some((b) => /\bpoppler-utils\b/.test(b));
    expect(installed).toBe(true);
  });
});
