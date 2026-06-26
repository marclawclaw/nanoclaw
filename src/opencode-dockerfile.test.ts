/**
 * Dependency guard for the OpenCode CLI integration point (host tree, vitest).
 *
 * The agent container installs the `opencode-ai` CLI globally from the
 * `container/cli-tools.json` manifest (upstream moved per-tool installs out of
 * the Dockerfile into this manifest + install-cli-tools.sh). A globally-installed
 * CLI binary is not importable or typed, so neither `tsc` nor a runtime import
 * can catch its removal — only the container image build would, and the skill's
 * validate step does not rebuild the image in CI. This structural test stands in
 * for that build leg: it parses the manifest and asserts the `opencode-ai` entry
 * is present and pinned (not `latest`).
 *
 * Pinning matters here beyond reproducibility: the `opencode-ai` CLI version must
 * match the `@opencode-ai/sdk` version the container provider imports. An
 * unpinned `latest` would silently upgrade the CLI past the SDK's compatible
 * range and break sessions. The test therefore also asserts the manifest CLI
 * version equals the SDK version pinned in the agent-runner package.json.
 */
import fs from 'fs';
import path from 'path';

import { describe, it, expect } from 'vitest';

function repoRoot(): string {
  // Walk up from this test file to the repo root (the dir holding container/),
  // so the test works wherever it is copied (src/ on the host, or the skill folder).
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'container', 'cli-tools.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('container/cli-tools.json not found walking up from ' + __dirname);
}

interface CliTool {
  name: string;
  version: string;
  onlyBuilt?: boolean;
}

describe('container CLI manifest installs the OpenCode CLI', () => {
  const root = repoRoot();
  const tools: CliTool[] = JSON.parse(fs.readFileSync(path.join(root, 'container', 'cli-tools.json'), 'utf8'));
  const opencode = tools.find((t) => t.name === 'opencode-ai');

  it('lists opencode-ai in cli-tools.json', () => {
    expect(opencode).toBeDefined();
  });

  it('pins opencode-ai to an exact version (not latest)', () => {
    expect(opencode?.version).toBeDefined();
    expect(opencode?.version).not.toBe('latest');
    expect(opencode?.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('matches the @opencode-ai/sdk version pinned in the agent-runner', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'container', 'agent-runner', 'package.json'), 'utf8'),
    );
    const sdkVersion = pkg.dependencies?.['@opencode-ai/sdk'] ?? pkg.devDependencies?.['@opencode-ai/sdk'];
    expect(sdkVersion).toBeDefined();
    expect(opencode?.version).toBe(sdkVersion);
  });
});
