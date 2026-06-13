import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

// Guards the local fork patch (upstream PR #2262) that forwards ANTHROPIC_BASE_URL
// into the opencode provider container. Without it, a non-Anthropic OpenCode
// provider (e.g. venice/kimi-k2-6 on the admin group) gets no baseURL and fails
// silently with "no providers found".
// If this fails, a pnpm install or providers-branch re-copy reverted it — re-add
// 'ANTHROPIC_BASE_URL' to the forwarded key list in src/providers/opencode.ts.
describe('opencode provider ANTHROPIC_BASE_URL forward (PR #2262)', () => {
  it('forwards ANTHROPIC_BASE_URL alongside OPENCODE_* into the container env', () => {
    const src = fs.readFileSync(path.join(__dirname, 'opencode.ts'), 'utf8');
    // The forwarding loop must include ANTHROPIC_BASE_URL.
    expect(src).toMatch(/for \(const key of \[[^\]]*'ANTHROPIC_BASE_URL'[^\]]*\] as const\)/);
  });
});
