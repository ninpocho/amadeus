declare module 'js-yaml' {
  export interface TypeOptions {
    kind: 'scalar' | 'sequence' | 'mapping';
    resolve?: (data: unknown) => boolean;
    construct?: (data: never) => unknown;
    instanceOf?: abstract new (...args: never[]) => unknown;
    predicate?: (data: unknown) => boolean;
    represent?: (data: unknown) => string;
  }

  export class Type {
    constructor(tag: string, options: TypeOptions);
  }

  export class Schema {
    extend(definition: Type | readonly Type[]): Schema;
  }

  export const DEFAULT_SCHEMA: Schema;

  export function load(input: string, options?: { schema?: Schema }): unknown;
  export function dump(
    value: unknown,
    options?: { schema?: Schema; noRefs?: boolean; lineWidth?: number },
  ): string;
}
