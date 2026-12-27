export interface ExtractedInterface {
  extends: string[]
  fields: Record<string, { type: string; optional: boolean }>
}

/** The `export interface <Name>HookInput` blocks of a declaration file, with each field's type and optionality. */
export function extractInterfaces(source: string): Record<string, ExtractedInterface>
