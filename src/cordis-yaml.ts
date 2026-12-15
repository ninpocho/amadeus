import yaml from 'js-yaml';

/**
 * Preserves Cordis `!!js` scalar expressions without evaluating them,
 * allowing `cordis.patch.yml` files to round-trip losslessly through `js-yaml`.
 */
export class CordisJsExpression {
  constructor(readonly code: string) {}
}

const cordisJsType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data: unknown) => typeof data === 'string',
  construct: (data: string) => new CordisJsExpression(data),
  instanceOf: CordisJsExpression,
  represent: (value: unknown) => (value as CordisJsExpression).code,
});

export const CORDIS_PATCH_SCHEMA = yaml.DEFAULT_SCHEMA.extend([cordisJsType]);

export function loadCordisPatch(input: string): unknown[] {
  const parsed = yaml.load(input, {schema: CORDIS_PATCH_SCHEMA}) ?? [];
  if (!Array.isArray(parsed)) {
    throw new Error('profile patch 应为数组');
  }
  return parsed;
}

export function dumpCordisPatch(operations: readonly unknown[]): string {
  return yaml.dump(operations, {
    schema: CORDIS_PATCH_SCHEMA,
    noRefs: true,
    lineWidth: -1,
  });
}
