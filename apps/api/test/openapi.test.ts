// docs/rest-api/openapi.yaml equals the generation from the Zod schemas (also run by
// scripts/check.sh through `node src/gen-openapi.ts --check`), and the spec documents every
// route with the key, the error shape and the period parameters of 5.3.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import YAML from 'yaml';

import { openapiYaml } from '../src/openapi.ts';

const file = join(import.meta.dirname, '..', '..', '..', 'docs', 'rest-api', 'openapi.yaml');

interface Spec {
  openapi: string;
  paths: Record<
    string,
    { get?: { security?: unknown; parameters?: { name: string; in: string; description?: string }[]; responses: Record<string, unknown> } }
  >;
  components: { securitySchemes: Record<string, unknown> };
}

describe('OpenAPI 3.1', () => {
  it('the committed openapi.yaml equals the generation', async () => {
    expect(readFileSync(file, 'utf8')).toBe(await openapiYaml());
  });

  it('every operation is GET with bearer auth, documents 401/429 and the period parameters', async () => {
    const spec = YAML.parse(await openapiYaml()) as Spec;
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' });
    const paths = Object.entries(spec.paths);
    expect(paths).toHaveLength(14);
    for (const [path, item] of paths) {
      expect(Object.keys(item), path).toEqual(['get']);
      expect(item.get?.security, path).toEqual([{ bearerAuth: [] }]);
      const codes = Object.keys(item.get?.responses ?? {});
      expect(codes, path).toEqual(expect.arrayContaining(['200', '401', '405', '429', '500']));
      // 400 only where there are parameters to get wrong.
      expect(codes.includes('400'), path).toBe((item.get?.parameters?.length ?? 0) > 0);
    }
    expect(spec.paths['/api/v1/sync/status']?.get?.responses['400']).toBeUndefined();
    const summary = spec.paths['/api/v1/summary']?.get?.parameters?.map((p) => p.name);
    expect(summary).toEqual(['period', 'from', 'to', 'compare', 'marketplace']);
    const product = spec.paths['/api/v1/products/{id}']?.get?.parameters?.find((p) => p.name === 'id');
    expect(product).toMatchObject({ in: 'path' });
    const reviewsCompare = spec.paths['/api/v1/reviews']?.get?.parameters?.find((p) => p.name === 'compare');
    expect(reviewsCompare?.description).toMatch(/^Ignored/);
    const campaign = spec.paths['/api/v1/ads/campaigns/{marketplace}/{campaign_id}']?.get?.parameters?.map((p) => p.name);
    expect(campaign).toContain('account_id');
  });
});
